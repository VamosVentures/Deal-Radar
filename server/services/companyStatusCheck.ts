import { getDb } from '../db/client';
import { getCompany, listCompanies, setCompanyMeta } from '../db/repos/companies';
import { getConfig, setConfig } from '../db/repos/operations';
import { audit } from '../lib/guard';
import { politeFetch } from '../sourcing/politeness';
import { isQuarantined, quarantine, unquarantine, verifyWebsite } from './issuerQualification';
import { sweepGeography } from './geographyGate';
import { normalizeCompanyName, normalizeDomain } from '../../shared/integrations';
import { z } from 'zod';

/**
 * The company status check — "do not include acquired or dead companies"
 * (review digest proposal, approved by Andrew 2026-12-01).
 *
 * For every company still in review it asks two questions:
 *   1. YC companies: what does the YC directory say — Active, Acquired,
 *      Inactive (shut down) or Public? Anything but Active excludes it.
 *   2. Does the company's own website still work? Down or parked on two
 *      checks at least WEBSITE_DEAD_AFTER_DAYS apart excludes it; one bad
 *      check only starts the clock. A site that loads but renders in the
 *      browser ("thin") is NOT dead.
 *
 * "Exclude" uses the existing disqualification mechanism: the company is
 * hidden from the ranking, the High-Fit count and All Deals (shown with
 * "Show disqualified"), never deleted, and its review status becomes
 * "Acquired / Inactive" unless a reviewer already closed it out. A
 * website-only exclusion is lifted automatically when the site comes
 * back. A reviewer can keep any company, and the check then never
 * excludes it again on its own.
 */

export const WEBSITE_DEAD_AFTER_DAYS = 3;
const DAY = 86_400_000;
/** Every exclusion this check makes starts with this, so it only ever lifts its own. */
export const STATUS_CHECK_REASON_PREFIX = 'Acquired or inactive —';
const LAST_RUN_KEY = 'company-status-check-last';
/** Statuses where a reviewer already closed the company out; the check leaves them alone. */
const CLOSED_STATUSES = ['Passed', 'Synced to HubSpot'];
const CONCURRENCY = 4;

export type StatusVerdict = 'active' | 'acquired' | 'inactive' | 'public' | 'website-dead' | 'website-failing' | 'unknown';

export interface StatusCheckSummary {
  startedAt: string;
  finishedAt: string | null;
  actor: string;
  checked: number;
  excluded: { id: string; name: string; reason: string }[];
  restored: { id: string; name: string }[];
  websiteFailing: number;
  errors: number;
}

const summarySchema = z.object({
  startedAt: z.string(), finishedAt: z.string().nullable(), actor: z.string(), checked: z.number(),
  excluded: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string() })),
  restored: z.array(z.object({ id: z.string(), name: z.string() })),
  websiteFailing: z.number(), errors: z.number(),
});

interface LivenessRow {
  company_id: string; last_checked_at: string; website_result: string | null; website_failing_since: string | null;
  yc_status: string | null; verdict: string; detail: string | null; kept_by: string | null; kept_at: string | null;
}

function livenessOf(id: string): LivenessRow | null {
  return (getDb().prepare('SELECT * FROM company_liveness WHERE company_id = ?').get(id) as unknown as LivenessRow | undefined) ?? null;
}

function saveLiveness(r: LivenessRow): void {
  getDb().prepare(`INSERT INTO company_liveness (company_id, last_checked_at, website_result, website_failing_since, yc_status, verdict, detail, kept_by, kept_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(company_id) DO UPDATE SET last_checked_at = excluded.last_checked_at, website_result = excluded.website_result,
      website_failing_since = excluded.website_failing_since, yc_status = excluded.yc_status, verdict = excluded.verdict,
      detail = excluded.detail, kept_by = excluded.kept_by, kept_at = excluded.kept_at`).run(
    r.company_id, r.last_checked_at, r.website_result, r.website_failing_since, r.yc_status, r.verdict, r.detail, r.kept_by, r.kept_at,
  );
}

function reviewStatusOf(id: string): string | null {
  const r = getDb().prepare('SELECT review_status FROM companies WHERE id = ?').get(id) as { review_status: string | null } | undefined;
  return r?.review_status ?? null;
}

function quarantineReasonOf(id: string): string | null {
  const r = getDb().prepare('SELECT quarantine_reason FROM companies WHERE id = ? AND quarantined = 1').get(id) as { quarantine_reason: string | null } | undefined;
  return r?.quarantine_reason ?? null;
}

const isYcCompany = (accelerator: string | undefined, evidenceSources: string[]) =>
  /\by ?combinator\b|\bYC\b/i.test(accelerator ?? '') || evidenceSources.some((s) => /y ?combinator/i.test(s));

/**
 * The YC directory's status for a company, matched by exact normalized
 * name or by website domain. null when the company is not found — which
 * is "unknown", never "inactive".
 */
export async function ycStatusFor(name: string, website: string | undefined): Promise<string | null> {
  const res = await politeFetch(`https://api.ycombinator.com/v0.1/companies?q=${encodeURIComponent(name)}`, {
    headers: { 'User-Agent': 'vamos-deal-radar', Accept: 'application/json' }, noCache: true,
  });
  if (!res.ok) return null;
  let data: { companies?: { name?: string; website?: string | null; status?: string | null }[] };
  try { data = JSON.parse(res.body); } catch { return null; }
  const wantName = normalizeCompanyName(name);
  const wantDomain = normalizeDomain(website ?? null);
  const hit = (data.companies ?? []).find((c) =>
    (c.name && normalizeCompanyName(c.name) === wantName) || (wantDomain && normalizeDomain(c.website ?? null) === wantDomain));
  return hit ? (hit.status ?? 'Active') : null;
}

/** Decide, from what the checks found, whether the company is still an operating, investable company. */
export function decideVerdict(args: {
  ycStatus: string | null; websiteFailed: boolean; failingSince: string | null; now: Date;
}): StatusVerdict {
  const yc = (args.ycStatus ?? '').trim().toLowerCase();
  if (yc === 'acquired') return 'acquired';
  if (yc === 'inactive') return 'inactive';
  if (yc === 'public') return 'public';
  if (args.websiteFailed) {
    const since = Date.parse(args.failingSince ?? '');
    return !Number.isNaN(since) && args.now.getTime() - since >= WEBSITE_DEAD_AFTER_DAYS * DAY ? 'website-dead' : 'website-failing';
  }
  return 'active';
}

const EXCLUDING: StatusVerdict[] = ['acquired', 'inactive', 'public', 'website-dead'];

function reasonFor(v: StatusVerdict, row: { website: string | null; failingSince: string | null }): string {
  switch (v) {
    case 'acquired': return `${STATUS_CHECK_REASON_PREFIX} the YC directory lists this company as Acquired.`;
    case 'inactive': return `${STATUS_CHECK_REASON_PREFIX} the YC directory lists this company as Inactive (shut down).`;
    case 'public': return `${STATUS_CHECK_REASON_PREFIX} the YC directory lists this company as Public — past the stage Vamos invests in.`;
    default: return `${STATUS_CHECK_REASON_PREFIX} its website (${row.website}) has been down or parked on every check since ${row.failingSince?.slice(0, 10)}.`;
  }
}

/** Check one company and apply the outcome. Returns what changed. */
export async function checkCompany(companyId: string, now = new Date()): Promise<{ verdict: StatusVerdict; excluded?: string; restored?: boolean }> {
  const c = getCompany(companyId);
  if (!c) return { verdict: 'unknown' };
  const prev = livenessOf(companyId);
  const yc = isYcCompany(c.accelerator, c.evidence.map((e) => e.source)) ? await ycStatusFor(c.name, c.website) : null;
  const web = c.website ? await verifyWebsite(c.website, c.name, { noCache: true }) : null;
  const websiteFailed = !!web && (web.level === 'unreachable' || web.parked);
  const failingSince = websiteFailed ? (prev?.website_failing_since ?? now.toISOString()) : null;
  const verdict = decideVerdict({ ycStatus: yc, websiteFailed, failingSince, now });
  const kept = !!prev?.kept_by;

  saveLiveness({
    company_id: companyId, last_checked_at: now.toISOString(),
    website_result: web ? (websiteFailed ? (web.parked ? 'parked' : 'unreachable') : web.thin ? 'thin' : 'ok') : 'absent',
    website_failing_since: failingSince, yc_status: yc, verdict,
    detail: web?.detail?.slice(0, 300) ?? null, kept_by: prev?.kept_by ?? null, kept_at: prev?.kept_at ?? null,
  });

  const ourExclusion = (quarantineReasonOf(companyId) ?? '').startsWith(STATUS_CHECK_REASON_PREFIX);
  if (EXCLUDING.includes(verdict) && !kept) {
    const reason = reasonFor(verdict, { website: c.website ?? null, failingSince });
    if (!isQuarantined(companyId) || ourExclusion) quarantine(companyId, reason);
    const status = reviewStatusOf(companyId);
    if (!status || !CLOSED_STATUSES.includes(status)) setCompanyMeta(companyId, { reviewStatus: 'Acquired / Inactive' });
    if (!ourExclusion) {
      audit({ provider: 'system', mode: 'local', action: 'company-status-exclude', subject: companyId, outcome: 'ok', detail: reason });
      return { verdict, excluded: reason };
    }
    return { verdict };
  }
  // Recovered (the website is back and YC does not say otherwise): lift
  // only an exclusion this check made, and only a website-based one — a
  // YC "Acquired" is not undone by a working website.
  if (ourExclusion && (verdict === 'active' || verdict === 'website-failing') && !['acquired', 'inactive', 'public'].includes(prev?.verdict ?? '')) {
    unquarantine(companyId);
    if (reviewStatusOf(companyId) === 'Acquired / Inactive') setCompanyMeta(companyId, { reviewStatus: 'Awaiting Review' });
    audit({ provider: 'system', mode: 'local', action: 'company-status-restore', subject: companyId, outcome: 'ok', detail: 'Website is working again.' });
    return { verdict, restored: true };
  }
  return { verdict };
}

let running: StatusCheckSummary | null = null;

export function statusCheckRunning(): StatusCheckSummary | null {
  return running;
}

export function lastStatusCheck(): StatusCheckSummary | null {
  return getConfig(LAST_RUN_KEY, summarySchema.nullable(), null);
}

/** Check every company still in review. Long-running (one polite fetch or two per company). */
export async function runStatusCheck(actor: string, now = () => new Date()): Promise<StatusCheckSummary> {
  if (running) throw Object.assign(new Error('A company status check is already running.'), { status: 409 });
  const summary: StatusCheckSummary = {
    startedAt: now().toISOString(), finishedAt: null, actor, checked: 0, excluded: [], restored: [], websiteFailing: 0, errors: 0,
  };
  running = summary;
  try {
    // The geography gate rides along weekly too, catching a location
    // edited since the last research run (services/geographyGate.ts).
    sweepGeography(undefined, `company status check (${actor})`);
    const queue =listCompanies().filter((c) => !CLOSED_STATUSES.includes(reviewStatusOf(c.id) ?? ''));
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try {
          const r = await checkCompany(c.id, now());
          summary.checked += 1;
          if (r.excluded) summary.excluded.push({ id: c.id, name: c.name, reason: r.excluded });
          if (r.restored) summary.restored.push({ id: c.id, name: c.name });
          if (r.verdict === 'website-failing') summary.websiteFailing += 1;
        } catch {
          summary.errors += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    summary.finishedAt = now().toISOString();
    setConfig(LAST_RUN_KEY, summary);
    audit({
      provider: 'system', mode: 'local', action: 'company-status-check', subject: actor, outcome: 'ok',
      detail: `${summary.checked} checked, ${summary.excluded.length} excluded, ${summary.restored.length} restored, ${summary.websiteFailing} website failing (clock started), ${summary.errors} errors`,
    });
    return summary;
  } finally {
    running = null;
  }
}

/** Weekly, from the scheduler tick: runs when the last full check is 7+ days old (or there has never been one). */
export async function maybeRunWeeklyStatusCheck(now = new Date()): Promise<StatusCheckSummary | null> {
  if (running) return null;
  const last = lastStatusCheck();
  if (last?.finishedAt && now.getTime() - Date.parse(last.finishedAt) < 7 * DAY) return null;
  return runStatusCheck('scheduler');
}

/** Companies this check currently excludes, for Settings. */
export function excludedByStatusCheck(): { id: string; name: string; reason: string; at: string }[] {
  return getDb().prepare(`SELECT id, name, quarantine_reason AS reason, quarantined_at AS at FROM companies
    WHERE quarantined = 1 AND quarantine_reason LIKE ? ORDER BY name`).all(`${STATUS_CHECK_REASON_PREFIX}%`) as
    { id: string; name: string; reason: string; at: string }[];
}

/** A reviewer keeps a company the check excluded: restore it, and never exclude it automatically again. */
export function keepCompany(companyId: string, reviewer: string): boolean {
  if (!getCompany(companyId)) return false;
  const prev = livenessOf(companyId);
  const nowIso = new Date().toISOString();
  saveLiveness({
    company_id: companyId, last_checked_at: prev?.last_checked_at ?? nowIso, website_result: prev?.website_result ?? null,
    website_failing_since: prev?.website_failing_since ?? null, yc_status: prev?.yc_status ?? null, verdict: prev?.verdict ?? 'unknown',
    detail: prev?.detail ?? null, kept_by: reviewer, kept_at: nowIso,
  });
  if ((quarantineReasonOf(companyId) ?? '').startsWith(STATUS_CHECK_REASON_PREFIX)) {
    unquarantine(companyId);
    if (reviewStatusOf(companyId) === 'Acquired / Inactive') setCompanyMeta(companyId, { reviewStatus: 'Awaiting Review' });
  }
  audit({ provider: 'system', mode: 'local', action: 'company-status-keep', subject: companyId, outcome: 'ok', detail: `Kept by ${reviewer}` });
  return true;
}

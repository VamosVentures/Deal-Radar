import { z } from 'zod';
import { getDb } from '../db/client';
import { getCompany, listCompanies } from '../db/repos/companies';
import { getConfig, setConfig } from '../db/repos/operations';
import { audit } from '../lib/guard';
import { quarantine, unquarantine } from './issuerQualification';
import { outsideUsLatAm } from '../../shared/geography';

/**
 * The geography gate for companies already in the Radar (Andrew,
 * 2026-12-09): a company known to be outside the US and Latin America is
 * disqualified, not just scored lower.
 *
 * New companies are stopped at the door — the sourcing thesis gate, the
 * email and spreadsheet intake, and the strict CSV upload all refuse them.
 * But a location is often learned only AFTER a company is in: research
 * fills in the HQ of an email lead or a sourced company that arrived with
 * none. So this runs after every research run, at server start (which is
 * how the companies already in the Radar when this shipped were
 * disqualified) and with the weekly company status check.
 *
 * Disqualify = the existing mechanism (companies.quarantined): hidden from
 * All Deals ("Show disqualified" reveals it), the Top 10 lists, High-Fit
 * and Overview counts; never deleted; review status and HubSpot untouched.
 * The reason starts with GEOGRAPHY_REASON_PREFIX, so this gate only ever
 * lifts its own disqualifications — when the location is corrected to a
 * US or LatAm one — and never one made for another reason.
 *
 * A reviewer can keep a company the gate got wrong (e.g. a "Vancouver"
 * that is Vancouver, WA): it is restored and never disqualified by this
 * gate again. Kept ids live in sourcing_config, so no schema change.
 */

export const GEOGRAPHY_REASON_PREFIX = 'Outside US / LatAm —';
const KEPT_KEY = 'geography-gate-kept';
const keptSchema = z.record(z.string(), z.object({ by: z.string(), at: z.string() }));

function kept(): Record<string, { by: string; at: string }> {
  return getConfig(KEPT_KEY, keptSchema, {});
}

function quarantineState(id: string): { quarantined: boolean; reason: string | null } {
  const r = getDb().prepare('SELECT quarantined, quarantine_reason FROM companies WHERE id = ?').get(id) as
    { quarantined: number; quarantine_reason: string | null } | undefined;
  return { quarantined: Number(r?.quarantined ?? 0) === 1, reason: r?.quarantine_reason ?? null };
}

export interface GeographySweep {
  disqualified: { id: string; name: string; place: string }[];
  restored: { id: string; name: string }[];
}

/**
 * Apply the rule to the given companies (default: every active company).
 * Pure database work, no network — cheap enough to run on every call.
 */
export function sweepGeography(companyIds?: readonly string[], actor = 'system'): GeographySweep {
  const result: GeographySweep = { disqualified: [], restored: [] };
  const keep = kept();
  const companies = companyIds
    ? companyIds.map((id) => getCompany(id)).filter((c): c is NonNullable<typeof c> => !!c)
    : listCompanies();
  for (const c of companies) {
    if (keep[c.id]) continue;
    const q = quarantineState(c.id);
    const ours = q.quarantined && (q.reason ?? '').startsWith(GEOGRAPHY_REASON_PREFIX);
    const abroad = outsideUsLatAm(c.city, c.state, [c.name, c.oneLiner].filter(Boolean).join(' \n '));
    if (abroad) {
      const reason = `${GEOGRAPHY_REASON_PREFIX} ${abroad.place}`;
      if (!q.quarantined) {
        quarantine(c.id, reason);
        result.disqualified.push({ id: c.id, name: c.name, place: abroad.place });
        audit({ provider: 'system', mode: 'local', action: 'geography-disqualify', subject: c.id, outcome: 'ok', detail: `${c.name}: ${reason} (by ${actor})` });
      } else if (ours && q.reason !== reason) {
        quarantine(c.id, reason); // location changed but still abroad: keep the reason accurate
      }
    } else if (ours) {
      unquarantine(c.id);
      result.restored.push({ id: c.id, name: c.name });
      audit({ provider: 'system', mode: 'local', action: 'geography-restore', subject: c.id, outcome: 'ok', detail: `${c.name}: location is no longer outside the US and Latin America (by ${actor}).` });
    }
  }
  return result;
}

/** Companies this gate currently disqualifies, for Settings. */
export function excludedByGeography(): { id: string; name: string; reason: string; at: string }[] {
  return getDb().prepare(`SELECT id, name, quarantine_reason AS reason, quarantined_at AS at FROM companies
    WHERE quarantined = 1 AND status = 'active' AND quarantine_reason LIKE ? ORDER BY name`).all(`${GEOGRAPHY_REASON_PREFIX}%`) as
    { id: string; name: string; reason: string; at: string }[];
}

/** Companies a reviewer kept despite a non-US location, for Settings. */
export function keptByGeography(): { id: string; name: string; by: string; at: string }[] {
  return Object.entries(kept())
    .map(([id, k]) => ({ id, name: getCompany(id)?.name ?? '', ...k }))
    .filter((k) => k.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A reviewer keeps a company the gate disqualified: restore it and never disqualify it on location again. */
export function keepCompanyDespiteGeography(companyId: string, reviewer: string): boolean {
  const c = getCompany(companyId);
  if (!c) return false;
  setConfig(KEPT_KEY, { ...kept(), [companyId]: { by: reviewer, at: new Date().toISOString() } });
  const q = quarantineState(companyId);
  if (q.quarantined && (q.reason ?? '').startsWith(GEOGRAPHY_REASON_PREFIX)) unquarantine(companyId);
  audit({ provider: 'system', mode: 'local', action: 'geography-keep', subject: companyId, outcome: 'ok', detail: `${c.name} kept by ${reviewer} despite a location outside the US and Latin America.` });
  return true;
}

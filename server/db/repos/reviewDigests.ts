import { getDb } from '../client';
import type {
  DigestCounts, DigestProposal, DigestProposalReply, DigestReply, ProposalStatus, ReviewDigest,
} from '../../../shared/reviewDigest';

/** Review digests and the proposals they make. See migration 29 and shared/reviewDigest.ts. */

interface DigestRow {
  id: string; created_at: string; period_from: string; period_to: string; trigger: string;
  triggered_by: string | null; status: string; counts_json: string; summary: string | null;
  themes_json: string | null; data_notes: string | null; model: string | null; cost_usd: number | null; error: string | null;
}
interface ProposalRow {
  id: number; digest_id: string; lever: string; title: string; change: string; rationale: string;
  evidence_json: string; supporting_decisions: number; confidence: string; status: string;
  decided_by: string | null; decided_at: string | null; decision_note: string | null;
}

const parse = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};

function rowToProposal(r: ProposalRow): DigestProposal {
  return {
    id: r.id, digestId: r.digest_id, lever: r.lever as DigestProposal['lever'], title: r.title, change: r.change,
    rationale: r.rationale, evidence: parse<string[]>(r.evidence_json, []), supportingDecisions: r.supporting_decisions,
    confidence: r.confidence as DigestProposal['confidence'], status: r.status as ProposalStatus,
    decidedBy: r.decided_by, decidedAt: r.decided_at, decisionNote: r.decision_note,
  };
}

function proposalsFor(digestId: string): DigestProposal[] {
  return (getDb().prepare('SELECT * FROM review_digest_proposals WHERE digest_id = ? ORDER BY id').all(digestId) as unknown as ProposalRow[])
    .map(rowToProposal);
}

function rowToDigest(r: DigestRow): ReviewDigest {
  return {
    id: r.id, createdAt: r.created_at, periodFrom: r.period_from, periodTo: r.period_to,
    trigger: r.trigger as ReviewDigest['trigger'], triggeredBy: r.triggered_by, status: r.status as ReviewDigest['status'],
    counts: parse<DigestCounts>(r.counts_json, { radarNotes: 0, radarDecisions: 0, hubspotDecisions: 0, omitted: 0, hubspotSkipped: null }),
    summary: r.summary, themes: parse<DigestReply['themes']>(r.themes_json, []), dataNotes: r.data_notes,
    model: r.model, costUsd: r.cost_usd, error: r.error, proposals: proposalsFor(r.id),
  };
}

export interface NewDigest {
  id: string;
  createdAt: string;
  periodFrom: string;
  periodTo: string;
  trigger: 'scheduled' | 'manual';
  triggeredBy: string | null;
  status: 'ok' | 'skipped' | 'error';
  counts: DigestCounts;
  reply?: DigestReply | null;
  model?: string | null;
  costUsd?: number | null;
  error?: string | null;
}

/** Store a digest and its proposals in one transaction. */
export function saveDigest(d: NewDigest): ReviewDigest {
  const db = getDb();
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO review_digests (id, created_at, period_from, period_to, trigger, triggered_by, status, counts_json,
      summary, themes_json, data_notes, model, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      d.id, d.createdAt, d.periodFrom, d.periodTo, d.trigger, d.triggeredBy, d.status, JSON.stringify(d.counts),
      d.reply?.summary ?? null, d.reply ? JSON.stringify(d.reply.themes) : null, d.reply?.dataNotes || null,
      d.model ?? null, d.costUsd ?? null, d.error ?? null,
    );
    const insert = db.prepare(`INSERT INTO review_digest_proposals (digest_id, lever, title, change, rationale, evidence_json,
      supporting_decisions, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const p of (d.reply?.proposals ?? []) as DigestProposalReply[]) {
      insert.run(d.id, p.lever, p.title, p.change, p.rationale, JSON.stringify(p.evidence), p.supportingDecisions, p.confidence);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getDigest(d.id)!;
}

export function getDigest(id: string): ReviewDigest | null {
  const row = getDb().prepare('SELECT * FROM review_digests WHERE id = ?').get(id) as unknown as DigestRow | undefined;
  return row ? rowToDigest(row) : null;
}

/** Newest first. */
export function listDigests(limit = 12): ReviewDigest[] {
  return (getDb().prepare('SELECT * FROM review_digests ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as unknown as DigestRow[])
    .map(rowToDigest);
}

/** The end of the newest digest that actually read data — the next digest starts there. */
export function lastSuccessfulPeriodEnd(): string | null {
  const row = getDb().prepare("SELECT period_to FROM review_digests WHERE status = 'ok' ORDER BY period_to DESC LIMIT 1").get() as
    { period_to: string } | undefined;
  return row?.period_to ?? null;
}

/**
 * The id a month's scheduled digest is stored under, e.g.
 * "digest-2026-12-scheduled". One per month by construction: the primary
 * key refuses a second, so two servers or two ticks cannot both run it.
 */
export const scheduledDigestId = (monthKey: string) => `digest-${monthKey}-scheduled`;

/** Whether this month's scheduled digest already ran (or was skipped), e.g. monthKey "2026-12". */
export function scheduledDigestExistsFor(monthKey: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM review_digests WHERE id = ?').get(scheduledDigestId(monthKey));
}

/** Every proposal ever approved and not yet implemented — the list Claude works from. */
export function approvedProposals(): DigestProposal[] {
  return (getDb().prepare("SELECT * FROM review_digest_proposals WHERE status = 'approved' ORDER BY decided_at, id").all() as unknown as ProposalRow[])
    .map(rowToProposal);
}

export function decideProposal(id: number, status: ProposalStatus, decidedBy: string, note: string | null): DigestProposal | null {
  const db = getDb();
  const res = db.prepare('UPDATE review_digest_proposals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?')
    .run(status, status === 'proposed' ? null : decidedBy, status === 'proposed' ? null : new Date().toISOString(), note, id);
  if (Number(res.changes) === 0) return null;
  const row = db.prepare('SELECT * FROM review_digest_proposals WHERE id = ?').get(id) as unknown as ProposalRow;
  return rowToProposal(row);
}

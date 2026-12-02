import { getDb } from '../client';
import { joinPassRevisitReasons, splitPassRevisitReasons } from '../../../shared/integrations';

/**
 * The team's call on a company, recorded when it is added to HubSpot: the
 * HubSpot stage and, for a Passed/Revisit stage, the pass/revisit reasons
 * and context. See migration 28. This is the label the "learn from
 * reviews" work reads — "synced to HubSpot" is not, because every company
 * is synced, fit or not.
 *
 * The reasons are a list (HubSpot's property is a multi-select). They are
 * kept in the `pass_reason` column joined by ";", exactly as HubSpot
 * stores them, so rows written while it was a single choice read back as
 * a one-item list — no migration needed.
 */
export interface StageDecision {
  companyId: string;
  hubspotStage: string;
  passReasons: string[];
  passNotes: string | null;
  decidedBy: string | null;
  decidedAt: string;
}

/**
 * Record a decision. Silently skipped for an id that is not a company on
 * record (e.g. a Stealth Radar person synced through the same popup) —
 * the HubSpot sync has already succeeded and must not fail over this.
 */
export function recordStageDecision(d: Omit<StageDecision, 'decidedAt'> & { decidedAt?: string }): boolean {
  const db = getDb();
  const exists = db.prepare('SELECT 1 FROM companies WHERE id = ?').get(d.companyId);
  if (!exists) return false;
  db.prepare(`INSERT INTO company_stage_decisions (company_id, hubspot_stage, pass_reason, pass_notes, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    d.companyId, d.hubspotStage, joinPassRevisitReasons(d.passReasons), d.passNotes || null, d.decidedBy, d.decidedAt ?? new Date().toISOString(),
  );
  return true;
}

/** Every decision for one company, oldest first. */
export function stageDecisionsFor(companyId: string): StageDecision[] {
  return (getDb().prepare(`SELECT company_id, hubspot_stage, pass_reason, pass_notes, decided_by, decided_at
    FROM company_stage_decisions WHERE company_id = ? ORDER BY decided_at, id`).all(companyId) as {
    company_id: string; hubspot_stage: string; pass_reason: string | null; pass_notes: string | null; decided_by: string | null; decided_at: string;
  }[]).map((r) => ({
    companyId: r.company_id, hubspotStage: r.hubspot_stage, passReasons: splitPassRevisitReasons(r.pass_reason),
    passNotes: r.pass_notes, decidedBy: r.decided_by, decidedAt: r.decided_at,
  }));
}

/** Every decision made in a time window, oldest first — what the monthly review digest reads. */
export function stageDecisionsBetween(fromIso: string, toIso: string): StageDecision[] {
  return (getDb().prepare(`SELECT company_id, hubspot_stage, pass_reason, pass_notes, decided_by, decided_at
    FROM company_stage_decisions WHERE decided_at >= ? AND decided_at < ? ORDER BY decided_at, id`).all(fromIso, toIso) as {
    company_id: string; hubspot_stage: string; pass_reason: string | null; pass_notes: string | null; decided_by: string | null; decided_at: string;
  }[]).map((r) => ({
    companyId: r.company_id, hubspotStage: r.hubspot_stage, passReasons: splitPassRevisitReasons(r.pass_reason),
    passNotes: r.pass_notes, decidedBy: r.decided_by, decidedAt: r.decided_at,
  }));
}

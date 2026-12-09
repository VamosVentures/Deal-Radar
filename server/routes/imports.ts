import { Router } from 'express';
import { z } from 'zod';
import { wrap } from './helpers';
import { getOpportunity, listDealEvidence } from '../db/repos/opportunities';
import { getQualification, listQuarantined } from '../services/issuerQualification';
import { audit } from '../lib/guard';
import { companyMetaView, getCompany, markRefreshed, setCompanyMeta } from '../db/repos/companies';
import { recordReviewDecision } from '../db/repos/operations';
import { COMPANY_STATUSES } from '../../shared/integrations';
import {
  clearImportedCompanies, csvImportedCount, importCompaniesCsv, importedCompanies,
} from '../services/imports';
import { resolveReviewer } from '../lib/reviewer';
import { deleteCompany } from '../services/companyRemoval';
import { refreshCompanyResearch } from '../services/companyRefresh';
import { allCompanyEnrichment } from '../services/enrichmentView';
import {
  confirmWebsite, previewWebsiteConfirmation, websiteConfirmationSchema,
} from '../services/websiteConfirmation';
import { applyTractionReview, currentTractionState, tractionHistory } from '../services/tractionReview';
import { decidePendingEvidence, listPendingEvidence } from '../services/pendingEvidence';

export const importsRouter = Router();

importsRouter.post('/companies/import-csv', wrap(async (req, res) => {
  const { csv } = z.object({ csv: z.string().min(10) }).parse(req.body);
  res.json(importCompaniesCsv(csv));
}));

importsRouter.get('/companies/imported', wrap(async (_req, res) => {
  // Opportunity classification and issuer qualification ride along with
  // the company list. They are per-company lookups the review queue needs
  // for EVERY row, so returning them here avoids the UI firing 176
  // follow-up requests to render one table.
  const companies = importedCompanies();
  const opportunities: Record<string, unknown> = {};
  const qualifications: Record<string, unknown> = {};
  const dealEvidence: Record<string, unknown[]> = {};
  const quarantine: Record<string, { reason: string; at: string }> = {};

  for (const q of listQuarantined()) quarantine[q.id] = { reason: q.reason, at: q.at };
  for (const c of companies as { id: string }[]) {
    const o = getOpportunity(c.id);
    if (o) opportunities[c.id] = o;
    const qual = getQualification(c.id);
    if (qual) qualifications[c.id] = qual;
    // Every reporting article, not just the primary one. A round covered
    // by three outlets is ONE event with three sources, and a reviewer
    // has to be able to see all three to judge it.
    const rows = listDealEvidence(c.id);
    if (rows.length > 0) dealEvidence[c.id] = rows;
  }

  res.json({
    companies,
    companyMeta: companyMetaView(),
    opportunities,
    qualifications,
    dealEvidence,
    quarantine,
    // Founder / vertical / stage enrichment, for the same reason as the
    // two maps above: every row in the review queue displays it, and the
    // alternative is one request per company.
    //
    // This is what replaced the four placeholders. Each field arrives as
    // a resolution state plus a summary written from the research record,
    // never as a null the UI has to render as "Unknown" — see
    // services/enrichmentView.ts.
    enrichment: allCompanyEnrichment(),
  });
}));

/** How many companies "Clear imported" would delete — shown in its confirmation dialog. */
importsRouter.get('/companies/imported/csv-count', wrap(async (_req, res) => {
  res.json({ count: csvImportedCount() });
}));

/**
 * Deletes every CSV-imported company. The caller must send the count the
 * person just confirmed; if it no longer matches (another upload landed,
 * or the request didn't come from the confirmation dialog at all) nothing
 * is deleted and the current count is returned so they can look again.
 * A bulk delete of real deal flow must never happen from a stray request.
 */
importsRouter.post('/companies/imported/clear', wrap(async (req, res) => {
  const { expectedCount } = z.object({ expectedCount: z.number().int().nonnegative() }).parse(req.body ?? {});
  const current = csvImportedCount();
  if (expectedCount !== current) {
    res.status(409).json({
      error: 'blocked',
      message: `Nothing was deleted: there are now ${current} CSV-imported companies, not ${expectedCount}. Review the number and confirm again.`,
      currentCount: current,
    });
    return;
  }
  const deleted = clearImportedCompanies(resolveReviewer(req)?.label ?? 'unknown');
  res.json({ ok: true, deleted });
}));

/**
 * Simple status lifecycle (New, Awaiting Review, Research Needed,
 * Approved for HubSpot, Synced to HubSpot, Monitor, Passed) — no full
 * CRM workflow, just the handful of decisions a reviewer actually
 * makes. Every transition is a recorded review decision.
 */
/**
 * Bulk status change for the review queue (Phase 10) — still not a
 * CRM workflow: only the four non-CRM-facing statuses are allowed
 * here. 'Approved for HubSpot' and 'Synced to HubSpot' are deliberately
 * excluded — HubSpot sync stays an individual, per-company action with
 * its own review screen (see /companies/:id/status for that one).
 * Every affected company gets its own review-decision + audit entry,
 * exactly like an individual status change would. Partial failures
 * (unknown id, already synced to HubSpot) are reported honestly, never
 * silently dropped or silently forced through.
 *
 * 'Passed' is excluded too (2026-12-09): passing a company is a
 * per-company review — a Passed/Revisit HubSpot stage with its required
 * pass reason, through the HubSpot popup. A bulk pass only flipped the
 * Radar status, sent nothing to HubSpot and recorded no reason.
 */
const BULK_STATUSES = ['Awaiting Review', 'Research Needed', 'Monitor'] as const;
importsRouter.post('/companies/:id/remove', wrap(async (req, res) => {
  const reviewer = resolveReviewer(req);
  if (!reviewer) {
    res.status(401).json({ error: 'auth_failed', message: 'Administrator sign-in required.' });
    return;
  }
  const { reason } = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
  const result = deleteCompany(req.params.id as string, reviewer.label, reason || null);
  if (!result.ok) {
    res.status(result.status).json({ error: result.status === 404 ? 'not_found' : 'conflict', message: result.error });
    return;
  }
  res.json({ ok: true, removed: result.removed });
}));

importsRouter.post('/companies/bulk-status', wrap(async (req, res) => {
  const { ids, status, actor } = z.object({
    ids: z.array(z.string().min(1)).min(1).max(200),
    status: z.enum(BULK_STATUSES),
    actor: z.string().default('team'),
  }).parse(req.body);

  const updated: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const company = getCompany(id);
    if (!company) {
      skipped.push({ id, reason: 'Company not found.' });
      continue;
    }
    const currentStatus = companyMetaView()[id]?.reviewStatus ?? 'New';
    if (currentStatus === 'Synced to HubSpot') {
      skipped.push({ id, reason: 'Already synced to HubSpot — bulk actions never change a completed CRM sync. Use the individual review screen if this is intentional.' });
      continue;
    }
    setCompanyMeta(id, { reviewStatus: status });
    recordReviewDecision({ subjectType: 'company', subjectId: id, decision: status, actor, reason: 'Bulk status change' });
    updated.push(id);
  }
  audit({
    provider: 'system', mode: 'local', action: 'company-bulk-status', subject: `${updated.length} compan${updated.length === 1 ? 'y' : 'ies'}`, outcome: skipped.length > 0 ? 'blocked' : 'ok',
    detail: `Bulk status → "${status}" by ${actor}: ${updated.length} updated, ${skipped.length} skipped.`,
  });
  res.json({ ok: true, status, updated, skipped });
}));

importsRouter.post('/companies/:id/status', wrap(async (req, res) => {
  const id = req.params.id as string;
  const { status, actor } = z
    .object({ status: z.enum(COMPANY_STATUSES), actor: z.string().default('team') })
    .parse(req.body);
  if (!getCompany(id)) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  setCompanyMeta(id, { reviewStatus: status });
  recordReviewDecision({ subjectType: 'company', subjectId: id, decision: status, actor });
  audit({ provider: 'system', mode: 'local', action: 'company-status', subject: id, outcome: 'ok', detail: `Status set to "${status}" by ${actor}` });
  res.json({ ok: true, status });
}));

/**
 * "Mark reviewed" for a stale company: stamps last_refreshed as of
 * today WITHOUT re-running any external lookup — it honestly records
 * that a human looked at it again, exactly like the bulk refresh
 * connector's semantics. For an actual live-research refresh, see
 * POST /companies/:id/refresh-research below — the two are
 * deliberately distinct actions.
 */
importsRouter.post('/companies/:id/refresh', wrap(async (req, res) => {
  const id = req.params.id as string;
  const { actor } = z.object({ actor: z.string().default('team') }).parse(req.body ?? {});
  if (!getCompany(id)) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  markRefreshed([id], today);
  recordReviewDecision({ subjectType: 'company', subjectId: id, decision: 'refreshed', actor });
  audit({ provider: 'system', mode: 'local', action: 'company-refresh', subject: id, outcome: 'ok', detail: `Marked reviewed/refreshed by ${actor} on ${today}` });
  res.json({ ok: true, lastRefreshed: today });
}));

/**
 * Analyst traction review.
 *
 * GET returns the current state and the full append-only history, so a
 * reviewer can see how a rating was reached and what it replaced.
 *
 * POST records a new review. It is REJECTED (422, with reasons) rather
 * than downgraded when a scoring state arrives without a source URL or a
 * substantive note — an opinion must not silently become points. See
 * shared/traction.ts and server/services/tractionReview.ts.
 *
 * No outbound request is made, so this needs no rate limit: it records
 * a judgement a person has already formed.
 */
/**
 * Pending evidence an extractor found and a person must rule on.
 *
 * Accepting a CLAIM is not the same as rating traction: this endpoint
 * records the decision and writes no score. The analyst still submits
 * the traction review separately, which carries its own validation and
 * appends its own scoring row.
 */
importsRouter.get('/companies/:id/pending-evidence', wrap(async (req, res) => {
  const id = req.params.id as string;
  if (!getCompany(id)) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  res.json({ companyId: id, items: listPendingEvidence(id) });
}));

importsRouter.post('/pending-evidence/:pendingId/decide', wrap(async (req, res) => {
  const parsed = z.object({
    status: z.enum(['accepted', 'rejected', 'edited']),
    actor: z.string().min(1).default('team'),
    note: z.string().max(2000).nullable().default(null),
    /** The corrected excerpt for an 'edited' decision. Never replaces the published quote. */
    editedQuote: z.string().min(1).max(2000).nullable().default(null),
  }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(422).json({ error: 'invalid_decision', messages: parsed.error.issues.map((i) => i.message) });
    return;
  }
  const result = decidePendingEvidence({ id: Number(req.params.pendingId), ...parsed.data });
  if (!result.ok) {
    /**
     * 409, not 404, when the item exists but is already decided.
     * Reporting "not found" for a row that is right there sends a
     * reviewer looking for a missing record instead of telling them a
     * colleague already ruled on it.
     */
    const alreadyDecided = /already/.test(result.error ?? '');
    const invalidEdit = /corrected excerpt/.test(result.error ?? '');
    res.status(alreadyDecided ? 409 : invalidEdit ? 422 : 404).json({
      error: alreadyDecided ? 'already_decided' : invalidEdit ? 'invalid_decision' : 'not_found',
      message: result.error,
    });
    return;
  }
  res.json({ ok: true });
}));

importsRouter.get('/companies/:id/traction', wrap(async (req, res) => {
  const id = req.params.id as string;
  if (!getCompany(id)) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  res.json({ companyId: id, state: currentTractionState(id), history: tractionHistory(id) });
}));

importsRouter.post('/companies/:id/traction', wrap(async (req, res) => {
  const id = req.params.id as string;
  const result = applyTractionReview({ ...(req.body ?? {}), companyId: id });
  if (!result.ok) {
    res.status(422).json({ error: 'invalid_traction_review', messages: result.errors });
    return;
  }
  res.json(result);
}));

/**
 * "Refresh live research" — actually re-queries live, company-level-
 * capable sources for this one company, merges new evidence (never
 * duplicated, never deleting history), recomputes the VamosVentures Fit
 * Score, and reports exactly what changed. See
 * server/services/companyRefresh.ts for the full algorithm. Rate-
 * limited in app.ts since this makes real outbound requests.
 */
importsRouter.post('/companies/:id/refresh-research', wrap(async (req, res) => {
  const id = req.params.id as string;
  const { actor } = z.object({ actor: z.string().default('team') }).parse(req.body ?? {});
  const result = await refreshCompanyResearch(id, actor);
  res.json(result);
}));

/**
 * Manual website confirmation — two deliberately separate steps.
 *
 * The automatic discoverer will not derive a domain for a common
 * single-word name, and that guard is not relaxed here (see
 * server/services/websiteConfirmation.ts). This is the human path: a
 * reviewer supplies the official site AND the source that establishes
 * it, sees the before/after, and only then confirms.
 *
 * PREVIEW WRITES NOTHING. It exists so "show the previous and proposed
 * values" is enforced by the API shape rather than by a UI convention —
 * a caller cannot reach the write without having been able to see the
 * change first, and the write itself still refuses without an explicit
 * `confirmed: true`.
 */
importsRouter.post('/companies/:id/website-confirmation/preview', wrap(async (req, res) => {
  const id = req.params.id as string;
  const input = websiteConfirmationSchema.parse(req.body);
  const preview = await previewWebsiteConfirmation(id, input);
  if (!preview) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  res.json(preview);
}));

importsRouter.post('/companies/:id/website-confirmation/confirm', wrap(async (req, res) => {
  const id = req.params.id as string;
  const { confirmed, ...rest } = z
    .object({ confirmed: z.literal(true, { message: 'A website confirmation requires an explicit human confirmation.' }) })
    .passthrough()
    .parse(req.body);
  const input = websiteConfirmationSchema.parse(rest);
  const result = await confirmWebsite(id, input, confirmed);
  if (!result) {
    res.status(404).json({ error: 'not_found', message: 'Company not found.' });
    return;
  }
  if (!result.ok) {
    res.status(422).json({ error: 'unprocessable', message: result.message, preview: result.preview });
    return;
  }
  res.json(result);
}));

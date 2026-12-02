import { z } from 'zod';
import { store } from '../lib/store';
import { audit } from '../lib/guard';
import {
  discoveryCandidateSchema, discoveryRequestSchema, discoveryRunSchema,
  RESTRICTED_SOURCES,
  type DiscoveryCandidate, type DiscoveryQuery, type DiscoveryRun, type DiscoverySourceId,
} from '../../shared/discovery';
import { importedCompanySchema, PLACEHOLDER_FOUNDED_YEAR, type ImportedCompany } from './imports';
import { runSource, type RawCandidate } from './sources';
import { detectDuplicate, existingCandidates } from '../sourcing/dedupe';
import { mergeIntoRun } from '../sourcing/enrich';
import { appendEvidence, findRemovedCompany, getCompany, saveCompany } from '../db/repos/companies';
import {
  getConfig, listRuns, recordReviewDecision, saveRun, saveScore, setConfig, updateRunCounts,
} from '../db/repos/operations';
import { scoreCompany } from '../../src/lib/scoring';
import { checkEntityType, classifyCandidate } from '../sourcing/classify';
import { evaluateThesisEligibility } from '../sourcing/thesisFilter';
import { assessQuality } from '../sourcing/qualitySignals';
import { batchToYear } from '../sourcing/adapters/ycombinator';
import type { Company, VerticalId } from '../../src/types';

// Deduplication lives in server/sourcing/dedupe.ts; re-exported here
// so existing imports (routes, tests) keep working.
export { detectDuplicate, existingCandidates };

/**
 * Discovery pipeline: run sources under strict budgets → normalize →
 * Zod-validate → duplicate-detect → persist candidates for HUMAN
 * preview. Import is a separate, explicit user action; imported
 * candidates land in Needs Review. Nothing is auto-approved,
 * auto-rejected, auto-synced, or auto-contacted — ever.
 */

const COST_PER_1K_TOKENS_USD = 0.003; // rough blended estimate, labeled as such

export function estimateCost(q: DiscoveryQuery): { estimatedTokens: number; estimatedCostUsd: number; note: string } {
  const estimatedTokens = Math.min(q.maxEstimatedTokens, q.maxModelCalls * 1200);
  return {
    estimatedTokens,
    estimatedCostUsd: Number(((estimatedTokens / 1000) * COST_PER_1K_TOKENS_USD).toFixed(4)),
    note: 'Rough estimate: API calls are free-tier public endpoints; model cost assumes ~1.2K tokens/call at a blended rate. Actual cost depends on the configured provider.',
  };
}

/** Reject restricted services by name anywhere in the request. */
export function assertNoRestrictedSources(raw: unknown): void {
  const text = JSON.stringify(raw ?? '').toLowerCase();
  const hit = RESTRICTED_SOURCES.find((s) => text.includes(s));
  if (hit) {
    throw Object.assign(
      new Error(`"${hit}" is a restricted source. LinkedIn, PitchBook, and Crunchbase are never scraped — use authorized licensed exports via the upload connector instead.`),
      { status: 422 },
    );
  }
}

// ── Normalization ────────────────────────────────────────────────

const STATE_IN_GEO: Record<string, string[]> = {
  'Preferred states': ['NM', 'NY', 'NJ', 'OR', 'CA', 'TX', 'IL'],
};

function normalizeCandidate(
  raw: RawCandidate,
  runId: string,
  sourceId: string,
  simulated: boolean,
  /**
   * How to mint this candidate's id. Injected because `store.nextId`
   * PERSISTS the counter it bumps, and a preview run must leave the
   * database byte-identical — including the id sequence. A preview
   * passes a purely in-memory counter instead.
   */
  nextId: () => string = () => store.nextId('cand'),
): unknown {
  const nextStep =
    raw.website ? `Verify the pitch and team on ${raw.website}, then classify vertical/stage.`
    : 'Requires manual review — locate an official website or filing before classifying.';
  return {
    id: nextId(),
    runId,
    discoveredAt: new Date().toISOString(),
    sourceId,
    simulated,
    externalId: raw.externalId ?? null,
    companyName: raw.companyName?.trim(),
    website: raw.website ?? 'Unknown',
    pitch: raw.pitch ?? 'Unknown',
    vertical: raw.vertical ?? 'Unknown',
    subcategory: raw.subcategory ?? 'Unknown',
    stage: raw.stage ?? 'Unknown',
    hqCity: raw.hqCity ?? 'Unknown',
    hqState: raw.hqState ?? 'Unknown',
    foundingYear: raw.foundingYear ?? null,
    founderNames: raw.founderNames ?? [],
    founderCount: raw.founderNames ? raw.founderNames.length : null,
    accelerator: raw.accelerator ?? 'Unknown',
    publicFunding: raw.publicFunding ?? 'Unknown',
    mostRecentRound: raw.mostRecentRound ?? 'Unknown',
    fundingDate: raw.fundingDate ?? null,
    tractionSignals: raw.tractionSignals ?? [],
    evidence: raw.evidence,
    confidence: raw.confidence,
    verificationStatus: 'Not verified',
    duplicateStatus: 'none',
    duplicateOfId: null,
    duplicateOfName: null,
    policyExceptionFlags: [],
    suggestedNextStep: nextStep,
    status: 'pending',
  };
}

function matchesQuery(c: DiscoveryCandidate, q: DiscoveryQuery): boolean {
  if (q.vertical && c.vertical !== 'Unknown' && c.vertical !== q.vertical) return false;
  if (q.stages.length > 0 && c.stage !== 'Unknown' && c.stage !== 'Stealth' && !q.stages.includes(c.stage as 'Pre-seed' | 'Seed' | 'Series A')) return false;
  if (c.confidence < q.minConfidence) return false;
  const geoStates = q.states.length > 0 ? q.states : STATE_IN_GEO[q.geography];
  if (geoStates && c.hqState !== 'Unknown' && !geoStates.includes(c.hqState)) return false;
  return true; // Unknown fields never exclude a candidate — humans decide.
}

/**
 * Evidence-recency threshold: drop a candidate whose evidence is ALL
 * older than the configured window. A candidate with no parseable
 * evidence date is never excluded this way — recency can't be judged,
 * so it isn't guessed.
 */
function passesEvidenceRecency(c: DiscoveryCandidate, q: DiscoveryQuery): boolean {
  if (q.minEvidenceRecencyDays === null) return true;
  const dated = c.evidence
    .map((e) => new Date(e.dateAccessed).getTime())
    .filter((t) => !Number.isNaN(t));
  if (dated.length === 0) return true;
  const ageDays = (Date.now() - Math.max(...dated)) / 86_400_000;
  return ageDays <= q.minEvidenceRecencyDays;
}

/**
 * 'stale-only' mode targets refreshing EXISTING companies, not finding
 * new ones: a candidate is kept only when it matches a company that
 * has gone unrefreshed for at least `staleAfterDays` (or never).
 */
function passesStaleOnlyFilter(c: DiscoveryCandidate, q: DiscoveryQuery): boolean {
  if (q.mode !== 'stale-only') return true;
  if (c.duplicateStatus === 'none' || !c.duplicateOfId) return false;
  const existing = getCompany(c.duplicateOfId);
  const last = existing?.lastRefreshed;
  if (!last) return true;
  const ageDays = (Date.now() - new Date(last).getTime()) / 86_400_000;
  return ageDays >= q.staleAfterDays;
}

// ── Overlap prevention ───────────────────────────────────────────
// One sourcing run (manual, scheduled, or an admin's "Run sourcing
// now") at a time. The lock is persisted (not just in-process) so it
// holds even across the scheduler's 15-minute tick and ad hoc admin
// triggers; a crashed run can't wedge it forever because a lock older
// than RUN_LOCK_STALE_MS is treated as abandoned and reclaimed.

const RUN_LOCK_KEY = 'discovery-run-lock';
const RUN_LOCK_STALE_MS = 15 * 60_000;
const runLockSchema = z.object({ startedAt: z.string(), initiatedBy: z.string() }).nullable();

function acquireRunLock(initiatedBy: string): boolean {
  const existing = getConfig(RUN_LOCK_KEY, runLockSchema, null);
  if (existing && Date.now() - new Date(existing.startedAt).getTime() < RUN_LOCK_STALE_MS) return false;
  setConfig(RUN_LOCK_KEY, { startedAt: new Date().toISOString(), initiatedBy });
  return true;
}
function releaseRunLock(): void {
  setConfig(RUN_LOCK_KEY, null);
}

/**
 * Monotonic, process-lifetime sequence for PREVIEW run ids.
 *
 * Not a timestamp: two previews in one process routinely start inside
 * the same millisecond (five verticals, mocked sources), and an id that
 * is merely "usually unique" produced a real misattribution — one
 * company's researched evidence reported under another company's name.
 * Not store.nextId either, because that persists, and a preview must
 * leave the id sequence exactly where it found it.
 */
let previewRunSeq = 0;

// ── Run pipeline ─────────────────────────────────────────────────

/** A preview run additionally carries the candidates it found but did not store. */
export type DiscoveryRunResult = DiscoveryRun & { previewCandidates?: DiscoveryCandidate[] };

export async function runDiscovery(rawReq: unknown, initiatedBy: string, runType: DiscoveryRun['runType'] = 'manual'): Promise<DiscoveryRunResult> {
  assertNoRestrictedSources(rawReq);
  /**
   * The USER-facing schema, not the internal one.
   *
   * Every wide-net run funnels through here — the API route, a scheduled
   * job, and the operator scripts alike — so this is the single place
   * the per-run ceilings can be enforced for all of them. A per-company
   * refresh does not pass through this function (it drives runSource
   * directly, one source at a time, under its own budget), which is why
   * breadth there is unaffected.
   */
  const q = discoveryRequestSchema.parse(rawReq);

  if (!acquireRunLock(initiatedBy)) {
    throw Object.assign(
      new Error('A sourcing run is already in progress. Wait for it to finish, or check back in a few minutes.'),
      { status: 409 },
    );
  }

  try {
    const startedAt = new Date();
    store.raw.discoveryCancelRequested = false;

    // A preview must not advance the persisted id counters either, so
    // both its run id and its candidate ids come from memory. The ids
    // are still unique within the run, which is all a preview needs —
    // nothing references them afterwards because nothing is stored.
    let previewSeq = 0;
    if (q.preview) previewRunSeq += 1;
    const runId = q.preview
      ? `preview-run-${startedAt.toISOString()}-${previewRunSeq}`
      : store.nextId('run');
    // Scoped to the RUN id, not a bare counter. A bare counter restarts
    // at 1 for every preview, so two previews in the same process (one
    // per vertical, say) minted the same ids — and any caller keying a
    // Map by candidate id silently got the last run's data for the
    // earlier run's company. That is exactly what happened the first
    // time: a fintech candidate was reported with a sustainability
    // company's cited evidence.
    const nextCandidateId = q.preview
      ? () => { previewSeq += 1; return `${runId}-cand-${previewSeq}`; }
      : () => store.nextId('cand');
    const sourceResults: DiscoveryRun['sourceResults'] = [];
    const errors: string[] = [];
    let apiCalls = 0;
    let discovered = 0;
    let duplicatesSkipped = 0;
    let duplicatesIdentified = 0;
    let filteredByPolicy = 0;
    let filteredByThesis = 0;
    let filteredByQuality = 0;
    let rejectedByValidation = 0;
    let enrichedInRun = 0;
    let mergedIntoPending = 0;
    let skippedRemoved = 0;
    let cancelled = false;
    const accepted: DiscoveryCandidate[] = [];
    // Snapshot of every prior candidate, parsed once (held under the run
    // lock, so nothing else can mutate the store underneath this run).
    // Reused below so a 'likely' duplicate of an already-PENDING
    // candidate from an earlier run enriches that row in place instead
    // of accumulating a second pending row for the same real company —
    // see the mergeIntoRun(pendingPrior, cand) call below.
    const priorAll = existingCandidates();
    const pendingPrior = priorAll.filter((c) => c.status === 'pending');

    /**
     * Consider one raw candidate; true when it was kept. (Factored out of
     * the source loop on 2026-12-01 so the top-up pass below can run the
     * exact same checks.)
     */
    const consider = (raw: Parameters<typeof normalizeCandidate>[0], sourceId: DiscoverySourceId, simulated: boolean): boolean => {
        const parsed = discoveryCandidateSchema.safeParse(normalizeCandidate(raw, runId, sourceId, simulated, nextCandidateId));
        if (!parsed.success) {
          rejectedByValidation += 1;
          return false;
        }
        let cand = parsed.data;
        if (!matchesQuery(cand, q)) return false;
        // A reviewer deleted this company on purpose (removed_companies) — never re-surface it.
        if (findRemovedCompany({ name: cand.companyName, website: cand.website, sourceId: cand.sourceId, externalId: cand.externalId })) {
          skippedRemoved += 1;
          return false;
        }
        if (!passesEvidenceRecency(cand, q)) { filteredByPolicy += 1; return false; }
        cand = { ...cand, ...detectDuplicate(cand) };
        if (cand.duplicateStatus !== 'none') duplicatesIdentified += 1;
        if (!passesStaleOnlyFilter(cand, q)) { filteredByPolicy += 1; return false; }
        if (cand.duplicateStatus === 'exact' && q.mode === 'new-only') {
          duplicatesSkipped += 1;
          return false; // still counted; humans can rerun in 'all' mode to see them
        }

        // ── Two-stage funnel ─────────────────────────────────────
        // Stage 1 decides whether a candidate could EVER be a Vamos
        // deal (hard thesis requirements); stage 2 decides which of the
        // survivors deserves expensive enrichment first. Both are
        // evaluated for every candidate and both verdicts are recorded
        // on the row regardless of what happens next, so a reviewer can
        // always see why something ranked where it did — including for
        // candidates that are kept.
        //
        // Neither stage touches the VamosVentures Fit Score. The triage
        // priority is a separate number, stored on the candidate, that
        // orders research effort; scoreCompany() below is called with
        // exactly the same inputs it always was.
        const eligibility = evaluateThesisEligibility(cand, q);
        const quality = assessQuality(cand);
        cand = {
          ...cand,
          thesisEligible: eligibility.eligible,
          thesisRejections: eligibility.rejections,
          qualityPriority: quality.priority,
          qualityBand: quality.band,
          qualitySignals: quality.signals,
          independentSources: quality.independentSources,
        };
        if (q.enforceThesisFilter && !eligibility.eligible) {
          filteredByThesis += 1;
          return false;
        }
        if (q.minQualityPriority !== null && quality.priority < q.minQualityPriority) {
          filteredByQuality += 1;
          return false;
        }
        // Enrichment: the same company surfaced by another source in THIS
        // run gains evidence + missing fields instead of a duplicate row.
        if (mergeIntoRun(accepted, cand)) {
          enrichedInRun += 1;
          return false;
        }
        // Same idea, but against a still-pending candidate from an
        // EARLIER run: without this, a 'likely' duplicate (fuzzy name or
        // founder-overlap match — never auto-merged into a real company)
        // accumulated a fresh pending row every time the same company
        // resurfaced, piling up identical review work instead of adding
        // new information to the one row a human still needs to decide.
        if (mergeIntoRun(pendingPrior, cand)) {
          mergedIntoPending += 1;
          return false;
        }
        accepted.push(cand);
        discovered += 1;
        return true;
    };

    /**
     * Fair share of the run's result slots (2026-12-01). Since every
     * search term runs, YC alone can return 40–60 companies; taken in
     * order, it filled the whole run and the sources after it (GitHub,
     * funding news) ran for nothing. Each source now gets an even share
     * of the slots still open, and slots a source cannot fill go back to
     * sources that had more, in source order, in the top-up pass below.
     */
    const leftovers: { sourceId: DiscoverySourceId; rest: Awaited<ReturnType<typeof runSource>>["candidates"]; simulated: boolean; resultIndex: number }[] = [];
    for (const [i, sourceId] of q.sources.entries()) {
      if (store.raw.discoveryCancelRequested) { cancelled = true; break; }
      if (discovered >= q.maxResults) {
        sourceResults.push({ sourceId, mode: 'skipped', found: 0, detail: 'Result budget reached before this source ran.' });
        continue;
      }
      let result;
      try {
        result = await runSource(sourceId, q, q.maxApiCalls - apiCalls);
      } catch (e) {
        errors.push(`${sourceId}: ${(e as Error).message}`);
        sourceResults.push({ sourceId, mode: 'failed', found: 0, detail: (e as Error).message });
        continue; // partial failure never loses other sources' work
      }
      apiCalls += result.apiCalls;
      const share = Math.ceil((q.maxResults - discovered) / (q.sources.length - i));
      let found = 0;
      let k = 0;
      for (; k < result.candidates.length; k++) {
        if (discovered >= q.maxResults || found >= share) break;
        if (consider(result.candidates[k], sourceId, result.mode !== 'live')) found += 1;
      }
      if (k < result.candidates.length) {
        leftovers.push({ sourceId, rest: result.candidates.slice(k), simulated: result.mode !== 'live', resultIndex: sourceResults.length });
      }
      sourceResults.push({ sourceId, mode: result.mode, found, detail: result.detail, ...(result.failureKind ? { failureKind: result.failureKind } : {}) });
      if (result.mode === 'failed') errors.push(`${sourceId}: ${result.detail}`);
    }
    // Top-up: open slots go back to sources that had more than their share.
    for (const l of leftovers) {
      if (cancelled) break;
      for (const raw of l.rest) {
        if (discovered >= q.maxResults) break;
        if (consider(raw, l.sourceId, l.simulated)) sourceResults[l.resultIndex].found += 1;
      }
    }
    // Preview runs persist NOTHING. Everything above this line is reads
    // and network calls against public sources; everything below is the
    // only place discovery writes anything at all, so a single guard
    // here is sufficient and cannot be bypassed by a caller.
    if (!q.preview) store.raw.discoveryCandidates = [...priorAll, ...accepted];

    const liveCount = sourceResults.filter((r) => r.mode === 'live').length;
    const simCount = sourceResults.filter((r) => r.mode === 'simulated').length;
    const failedCount = sourceResults.filter((r) => r.mode === 'failed').length;
    const budgetWarnings: string[] = [];
    if (apiCalls >= q.maxApiCalls) budgetWarnings.push('API-call budget reached');
    if (discovered >= q.maxResults) budgetWarnings.push('Result budget reached');

    const cost = estimateCost(q);
    const completedAt = new Date();
    const run: DiscoveryRun = discoveryRunSchema.parse({
      id: runId,
      at: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      runType,
      mode: liveCount > 0 && simCount > 0 ? 'mixed' : liveCount > 0 ? 'live' : simCount > 0 ? 'simulated' : 'local',
      query: q,
      sourceResults,
      discovered,
      updatedExisting: 0,
      duplicatesSkipped,
      duplicatesIdentified,
      filteredByPolicy,
      filteredByThesis,
      filteredByQuality,
      preview: q.preview,
      rejectedByValidation,
      imported: 0,
      errors,
      apiCalls,
      modelCalls: 0,
      estimatedTokens: 0, // model calls are not used during discovery itself
      estimatedCostUsd: 0,
      durationMs: completedAt.getTime() - startedAt.getTime(),
      status: cancelled ? 'Cancelled'
        : failedCount > 0 && discovered === 0 && failedCount === sourceResults.length ? 'Failed'
        : failedCount > 0 || budgetWarnings.length > 0 ? 'Completed with warnings'
        : liveCount === 0 ? 'Simulated'
        : 'Completed',
      initiatedBy,
    });
    void cost;
    if (!q.preview) {
      saveRun(run);
      store.save();
    }
    // The audit entry is written either way: a preview really did make
    // real requests to real third parties, and an unlogged network call
    // is exactly the kind of thing this ledger exists to prevent.
    audit({
      provider: 'system', mode: liveCount > 0 ? 'live' : 'local', action: 'discovery-run',
      subject: `${q.sources.join(',')}`, outcome: run.status === 'Failed' ? 'error' : 'ok',
      detail: `${q.preview ? 'PREVIEW (nothing persisted) — ' : ''}${discovered} discovered, ${enrichedInRun} enriched cross-source, ${duplicatesIdentified} duplicates identified (${duplicatesSkipped} skipped, ${mergedIntoPending} merged into an existing pending candidate), ${filteredByPolicy} filtered by recency/refresh-age policy, ${filteredByThesis} filtered by thesis eligibility, ${filteredByQuality} below the triage-priority floor, ${skippedRemoved > 0 ? `${skippedRemoved} skipped as previously removed by a reviewer, ` : ''}${rejectedByValidation} rejected, ${apiCalls} API calls, status ${run.status}${budgetWarnings.length > 0 ? ` (${budgetWarnings.join('; ')})` : ''}`,
    });
    // Preview callers need the candidates themselves to report on; they
    // are attached OUTSIDE the persisted run shape, because a run row is
    // a summary and this array is deliberately never stored.
    return q.preview ? Object.assign(run, { previewCandidates: accepted }) : run;
  } finally {
    releaseRunLock();
  }
}

export function cancelDiscovery(): void {
  store.raw.discoveryCancelRequested = true;
  store.save();
}

export function discoveryRuns(): DiscoveryRun[] {
  return listRuns();
}

// ── Selective import (explicit human action) ─────────────────────

const importRequestSchema = z.object({
  candidateIds: z.array(z.string()).min(1),
  actor: z.string().default('team'),
  /** For likely/exact duplicates: 'merge-evidence' appends the candidate's evidence to the existing record. */
  duplicateAction: z.enum(['skip', 'merge-evidence', 'import-anyway']).default('skip'),
});

/**
 * Why a candidate did not become a company. Machine-readable so callers
 * can aggregate honestly instead of printing a wall of prose — the
 * previous populate script discarded the reason strings entirely, which
 * made a 100% rejection rate look like a silent failure.
 */
export type ImportSkipCode =
  | 'not-found'
  | 'terminal-status'          // already imported/merged/dismissed
  | 'exact-duplicate'
  | 'possible-duplicate'
  | 'unsupported-entity-type'  // a fund, university, or government body
  | 'unclassifiable-sector'    // published text carries no sector signal
  | 'validation-failed'        // failed the ImportedCompany schema
  | 'removed-by-reviewer';     // deleted on purpose (removed_companies)

export interface ImportSkip {
  id: string;
  code: ImportSkipCode;
  reason: string;
  companyName?: string;
}

/** A genuine error, as opposed to a policy decision. Kept separate from `skipped`. */
export interface ImportFailure {
  id: string;
  reason: string;
  companyName?: string;
}

export interface ImportOutcome {
  imported: string[];
  merged: string[];
  skipped: ImportSkip[];
  /** Unexpected errors (DB conflict, constraint violation, thrown exception). */
  failed: ImportFailure[];
  /** Counts, so a caller cannot accidentally report success by ignoring the arrays. */
  counts: { requested: number; imported: number; merged: number; skipped: number; failed: number };
}

export function importCandidates(rawReq: unknown): ImportOutcome {
  const req = importRequestSchema.parse(rawReq);
  const all = existingCandidates();
  const outcome: ImportOutcome = {
    imported: [], merged: [], skipped: [], failed: [],
    counts: { requested: req.candidateIds.length, imported: 0, merged: 0, skipped: 0, failed: 0 },
  };
  const skip = (id: string, code: ImportSkipCode, reason: string, companyName?: string) => {
    outcome.skipped.push({ id, code, reason, companyName });
  };

  for (const id of req.candidateIds) {
    const cand = all.find((c) => c.id === id);
    if (!cand) { skip(id, 'not-found', 'Candidate not found.'); continue; }
    if (cand.status !== 'pending') {
      skip(id, 'terminal-status', `Already ${cand.status}.`, cand.companyName); continue;
    }
    if (findRemovedCompany({ name: cand.companyName, website: cand.website, sourceId: cand.sourceId, externalId: cand.externalId })) {
      skip(id, 'removed-by-reviewer', 'A reviewer deleted this company on purpose — not re-imported.', cand.companyName); continue;
    }

    if (cand.duplicateStatus !== 'none') {
      if (req.duplicateAction === 'skip') {
        skip(
          id,
          cand.duplicateStatus === 'exact' ? 'exact-duplicate' : 'possible-duplicate',
          `${cand.duplicateStatus === 'exact' ? 'Exact' : 'Possible'} duplicate of ${cand.duplicateOfName} — left pending (choose merge or import-anyway).`,
          cand.companyName,
        );
        continue;
      }
      if (req.duplicateAction === 'merge-evidence' && cand.duplicateOfId) {
        mergeEvidenceIntoExisting(cand);
        cand.status = 'merged';
        outcome.merged.push(id);
        recordReviewDecision({ subjectType: 'candidate', subjectId: cand.id, decision: 'merged-evidence', actor: req.actor, reason: `into ${cand.duplicateOfName}` });
        continue;
      }
    }

    // Entity type first: a fund called "…Robotics Fund II, L.P." would
    // otherwise classify as robotics and import as though it were a startup.
    const entity = checkEntityType(cand.companyName);
    if (!entity.isOperatingCompany) {
      skip(id, 'unsupported-entity-type', entity.reason, cand.companyName);
      continue;
    }

    // Resolve the sector. Adapters do not set one — every candidate
    // arrives 'Unknown' — so before this existed the schema gate below
    // rejected 100% of candidates and nothing could ever be imported.
    // Classification reads only text the source actually published and
    // returns null rather than guessing, so an unclassifiable candidate
    // is still refused; it just is not the default outcome any more.
    const resolved = resolveVertical(cand);
    if (!resolved.vertical) {
      skip(id, 'unclassifiable-sector', resolved.reason, cand.companyName);
      continue;
    }

    const company = candidateToImportedCompany(cand, resolved.vertical);
    if (!company.success) {
      skip(id, 'validation-failed', company.reason, cand.companyName);
      continue;
    }

    try {
      saveCompany(company.value, {
        origin: 'extracted', // public-source extraction; verified fields are never downgraded
        source: `discovery:${cand.sourceId}`,
        externalId: cand.externalId ? { sourceId: cand.sourceId, externalId: cand.externalId } : undefined,
        reviewStatus: 'Awaiting Review',
        discoverySource: cand.sourceId,
        discoveredAt: cand.discoveredAt.slice(0, 10),
        discoveryRunId: cand.runId,
        unknownFields: company.unknownFields,
      });
      saveScore(company.value.id, scoreCompany(company.value as unknown as Company), company.value.evidence.map((e) => e.url));
      recordReviewDecision({ subjectType: 'candidate', subjectId: cand.id, decision: 'imported', actor: req.actor });
      cand.status = 'imported';
      outcome.imported.push(id);
    } catch (e) {
      // A database conflict or constraint violation on ONE candidate must
      // not discard the candidates that already imported successfully.
      outcome.failed.push({ id, reason: (e as Error).message, companyName: cand.companyName });
    }
  }

  outcome.counts = {
    requested: req.candidateIds.length,
    imported: outcome.imported.length,
    merged: outcome.merged.length,
    skipped: outcome.skipped.length,
    failed: outcome.failed.length,
  };

  store.raw.discoveryCandidates = all;
  // Reflect import counts on the originating runs.
  const runIds = new Set(all.map((c) => c.runId));
  for (const runId of runIds) {
    updateRunCounts(runId, {
      imported: all.filter((c) => c.runId === runId && c.status === 'imported').length,
      updatedExisting: all.filter((c) => c.runId === runId && c.status === 'merged').length,
    });
  }
  store.save();
  audit({
    provider: 'system', mode: 'local', action: 'discovery-import', subject: req.candidateIds.join(','),
    outcome: 'ok',
    detail: `${outcome.imported.length} imported to Awaiting Review, ${outcome.merged.length} merged, ${outcome.skipped.length} skipped — by ${req.actor}. No outreach, approval, or sync happened automatically.`,
  });
  return outcome;
}

/**
 * A human classifying a candidate the deterministic classifier refused
 * (no sector signal in the published text). This is the only way such
 * a candidate can ever become importable — the classifier's refusal is
 * never overridden automatically, by a looser threshold or otherwise;
 * a person has to make and own the call. Only 'pending' candidates can
 * be reclassified: once imported/merged, its vertical lives on the
 * saved company record instead.
 */
export function setCandidateVertical(id: string, vertical: VerticalId, actor: string): DiscoveryCandidate {
  const all = existingCandidates();
  const cand = all.find((c) => c.id === id);
  if (!cand) throw Object.assign(new Error('Candidate not found.'), { status: 404 });
  if (cand.status !== 'pending') {
    throw Object.assign(new Error(`Candidate is already ${cand.status} — its vertical cannot be changed here.`), { status: 409 });
  }
  const previous = cand.vertical;
  cand.vertical = vertical;
  store.raw.discoveryCandidates = all;
  store.save();
  audit({
    provider: 'system', mode: 'local', action: 'candidate-set-vertical', subject: id, outcome: 'ok',
    detail: `${cand.companyName}: ${previous} → ${vertical}, set by ${actor} — a human decision, not the automated classifier.`,
  });
  return cand;
}

/**
 * Remove a candidate from Candidate Preview without importing it — the
 * schema and the dedupe pool (server/sourcing/dedupe.ts's
 * candidateRecords) already anticipated a 'dismissed' status, but
 * nothing ever actually set one. Terminal, like import/merge: a
 * dismissed candidate stays on record for the audit trail rather than
 * being deleted outright, and drops out of future duplicate-matching
 * exactly as an imported one does, so it can't come back as a
 * "possible duplicate of a candidate we already looked at and passed on".
 */
export function dismissCandidate(id: string, actor: string): DiscoveryCandidate {
  const all = existingCandidates();
  const cand = all.find((c) => c.id === id);
  if (!cand) throw Object.assign(new Error('Candidate not found.'), { status: 404 });
  if (cand.status !== 'pending') {
    throw Object.assign(new Error(`Candidate is already ${cand.status} — it cannot be dismissed.`), { status: 409 });
  }
  cand.status = 'dismissed';
  store.raw.discoveryCandidates = all;
  store.save();
  recordReviewDecision({ subjectType: 'candidate', subjectId: id, decision: 'dismissed', actor });
  audit({
    provider: 'system', mode: 'local', action: 'candidate-dismiss', subject: id, outcome: 'ok',
    detail: `${cand.companyName} dismissed by ${actor}. Removed from Candidate Preview; no company record was ever created.`,
  });
  return cand;
}

/**
 * Decide a candidate's sector.
 *
 * Adapters never populate `vertical` — every candidate arrives
 * 'Unknown'. If the source DID give us one, that wins. Otherwise the
 * deterministic classifier reads the published name/pitch/subcategory/
 * evidence. It returns null when the text carries no clear signal, and
 * that refusal is preserved: an unclassifiable candidate is still not
 * imported. What changed is that a candidate whose own text plainly says
 * "robotics" is no longer thrown away.
 *
 * A vertical set by setCandidateVertical() above takes this same path:
 * it is no longer 'Unknown', so it is honored here exactly as a
 * source-supplied one would be — the reason string says "assigned"
 * instead of "supplied by the source" so the distinction stays visible
 * downstream.
 */
export function resolveVertical(c: DiscoveryCandidate): { vertical: VerticalId | null; reason: string; matched: string[] } {
  if (c.vertical !== 'Unknown') {
    return { vertical: c.vertical as VerticalId, reason: 'Sector supplied by the source or assigned by a reviewer.', matched: [] };
  }
  const cls = classifyCandidate({
    companyName: c.companyName,
    pitch: c.pitch !== 'Unknown' ? c.pitch : undefined,
    subcategory: c.subcategory !== 'Unknown' ? c.subcategory : undefined,
    evidenceText: c.evidence.map((e) => e.claim).join(' '),
  });
  if (!cls.vertical) {
    return {
      vertical: null,
      reason: 'No sector signal in the published text — left for a human to classify rather than guessed.',
      matched: [],
    };
  }
  return {
    vertical: cls.vertical,
    reason: `Classified as ${cls.vertical} from published text (${cls.matched.slice(0, 4).join(', ')}).`,
    matched: cls.matched,
  };
}

/** A YC batch code like "W23" out of an accelerator string like "Y Combinator (W23)". */
function extractYcBatch(accelerator: string | undefined): string | null {
  const m = accelerator?.match(/\(([A-Za-z]+\d{2})\)/);
  return m ? m[1] : null;
}

/** Candidates become imported companies only with honest defaults — Unknowns stay visible. */
export function candidateToImportedCompany(
  c: DiscoveryCandidate,
  vertical: VerticalId,
): { success: true; value: ImportedCompany; unknownFields: readonly ('foundedYear')[] } | { success: false; reason: string } {
  // No source we scrape publishes a founding date directly (see
  // shared/discovery.ts), so `c.foundingYear` is null for every candidate
  // today. It previously fell straight through to the current calendar
  // year — a fabricated "fact" (e.g. a company in YC's Winter 2020 batch
  // was stamped "founded 2026") that contradicted this function's own
  // "honest defaults" rule above. A YC batch code is a real, if
  // approximate, signal — founders apply within roughly a year of
  // starting the company — so it's used here before giving up.
  //
  // When even that is unavailable (SEC, GitHub, SBIR and every non-YC
  // source, which carry no batch code), there is genuinely nothing to
  // derive from: the year is reported as UNKNOWN rather than invented,
  // and the placeholder below is never shown as a fact.
  const derivedYear = c.foundingYear ?? batchToYear(extractYcBatch(c.accelerator));
  const foundedYear = derivedYear ?? PLACEHOLDER_FOUNDED_YEAR;
  const parsed = importedCompanySchema.safeParse({
    id: `disc-${c.id}`,
    name: c.companyName,
    oneLiner: c.pitch !== 'Unknown' ? c.pitch : 'Unknown — pitch not yet verified',
    vertical,
    subcategory: c.subcategory !== 'Unknown' ? c.subcategory : 'Unclassified — requires manual review',
    // Previously 'Unknown' was rewritten to 'Stealth', which asserted
    // something about the company that we had not established.
    stage: c.stage,
    city: c.hqCity !== 'Unknown' ? c.hqCity : 'Unknown',
    state: c.hqState !== 'Unknown' ? c.hqState : '??',
    foundedYear,
    teamSize: Math.max(1, c.founderCount ?? 1),
    website: c.website !== 'Unknown' ? c.website : undefined,
    raising: c.publicFunding !== 'Unknown' ? c.publicFunding : undefined,
    accelerator: c.accelerator !== 'Unknown' ? c.accelerator : undefined,
    lastFundingDate: c.fundingDate && /^\d{4}-\d{2}-\d{2}$/.test(c.fundingDate) ? c.fundingDate : undefined,
    traction: {
      level: 0,
      note: c.tractionSignals.length > 0 ? `Signals only: ${c.tractionSignals.join('; ')} (unrated — needs analyst review)` : 'Unknown — not yet researched',
    },
    founders: (c.founderNames.length > 0 ? c.founderNames : ['Unknown founder']).map((n) => ({
      name: n === 'Unknown founder' ? n : n,
      role: 'Unknown',
      background: 'Unknown — requires manual research',
    })),
    evidence: c.evidence.map((e) => ({
      claim: e.claim, source: e.source, url: e.url, date: e.dateAccessed,
      type: 'Database record' as const,
    })),
    flags: c.policyExceptionFlags,
    imported: true as const,
  });
  if (!parsed.success) {
    return { success: false, reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { success: true, value: parsed.data, unknownFields: derivedYear === null ? ['foundedYear'] : [] };
}

/** Merge candidate evidence into the matched record — appends, never overwrites; conflicts stay visible. */
function mergeEvidenceIntoExisting(cand: DiscoveryCandidate): void {
  const targetId = cand.duplicateOfId!;
  const newEvidence = cand.evidence.map((e) => ({
    claim: e.claim, source: e.source, url: e.url, date: e.dateAccessed, type: 'Database record' as const,
  }));
  if (getCompany(targetId)) {
    // Append-only into the database: conflicting claims are preserved side by side.
    appendEvidence(targetId, newEvidence, 'merge');
    return;
  }
  // Target is another pending candidate — append onto its evidence list.
  const all = existingCandidates();
  const target = all.find((c) => c.id === targetId);
  if (target) {
    const cited = new Set(target.evidence.map((e) => e.url));
    target.evidence = [
      ...target.evidence,
      ...cand.evidence.filter((e) => !cited.has(e.url)),
    ];
    store.raw.discoveryCandidates = all;
    store.save();
  }
}

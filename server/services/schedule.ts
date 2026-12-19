import { maybeRunScheduledDigest } from './reviewDigest';
import { maybeRunWeeklyStatusCheck } from './companyStatusCheck';
import { maybeTakeWeeklyStaleSnapshot } from './staleSnapshots';
import { computeExecutiveKpis } from './executiveKpis';
import { z } from 'zod';
import { schedulerEnabled } from '../env';
import { store } from '../lib/store';
import { audit } from '../lib/guard';
import { getConfig, setConfig } from '../db/repos/operations';
import {
  MAX_RESULTS_PER_RUN, MAX_SOURCES_PER_RUN, scheduledJobSchema, scheduledJobTimingSchema,
  type DiscoveryQuery, type DiscoveryRun, type ScheduledJob,
} from '../../shared/discovery';
import { latestSlot, nextSlot, WEEKDAYS } from '../../shared/scheduleTime';
import { runDiscovery, importCandidates } from './discovery';
import { existingCandidates } from '../sourcing/dedupe';
import { runEnrichment } from './enrichment';

const JOBS_KEY = 'scheduled-jobs';

/**
 * Test-only override for the enrichment call `autoImportRun` makes.
 *
 * Real enrichment does real outbound HTTP against whatever domains the
 * newly-imported companies carry, and there is no per-test network mock
 * for this layer the way `installFixtureSources` provides one for
 * discovery. With no override installed, `autoImportRun` skips the
 * enrichment call entirely in the test environment (see below) — safe by
 * default. A test that wants to assert the wiring itself installs a spy
 * here instead of relying on that default.
 */
let enrichmentRunnerOverride: typeof runEnrichment | null = null;
export function __setEnrichmentRunnerForTests(runner: typeof runEnrichment | null): void {
  enrichmentRunnerOverride = runner;
}

/**
 * Auto-imports a run's own new candidates instead of leaving them for a
 * human to import from the candidate preview, and immediately researches
 * them — by explicit request, now every discovery run (scheduled or
 * manually triggered from the Discovery page) does both; contrast
 * server/services/discovery.ts's importCandidates, which every OTHER
 * caller (selective import, CSV, etc.) still treats as a distinct human
 * action. Import is scoped to exactly the candidates THIS run produced
 * (matched by runId), so a human's still-pending candidates from a
 * DIFFERENT run are never swept in. Duplicates are skipped rather than
 * merged or force-imported, matching the UI's own default policy.
 *
 * Skip reasons are audited rather than discarded: with no human import
 * click to notice a candidate went missing, a duplicate/unclassifiable/
 * validation skip here would otherwise be silently unrecoverable.
 *
 * Enrichment runs on exactly the companies THIS call newly created —
 * never `outcome.merged` (an exact match to an existing record, which a
 * human may already be mid-review on) — through the same pipeline the
 * "Research again" button uses (`apply: true`), so a reviewer opening
 * "Awaiting Review" finds a founder/website/vertical already researched
 * where public evidence exists, rather than the raw import placeholder.
 * A research failure is audited and never rolls back or blocks the
 * import: a company that fails research still lands in the queue, just
 * unenriched, exactly as it did before this existed.
 */
export async function autoImportRun(run: DiscoveryRun, actor: string): Promise<string[]> {
  const ids = existingCandidates()
    .filter((c) => c.runId === run.id && c.status === 'pending')
    .map((c) => c.id);
  if (ids.length === 0) return [];
  const outcome = importCandidates({ candidateIds: ids, actor, duplicateAction: 'skip' });
  for (const s of outcome.skipped) {
    audit({
      provider: 'system', mode: 'local', action: 'auto-import-skip', subject: s.id, outcome: 'blocked',
      detail: `${s.companyName ?? s.id} — ${s.code}: ${s.reason}`,
    });
  }
  const runner = enrichmentRunnerOverride ?? (process.env.NODE_ENV === 'test' ? null : runEnrichment);
  if (outcome.imported.length > 0 && runner) {
    try {
      await runner({ apply: true, companyIds: outcome.imported, initiatedBy: `${actor} (auto-enrich)` });
    } catch (e) {
      audit({
        provider: 'system', mode: 'local', action: 'auto-enrich-failed', subject: run.id, outcome: 'error',
        detail: `Research failed for ${outcome.imported.length} newly-imported company/companies: ${(e as Error).message}`,
      });
    }
  }
  return outcome.imported;
}

function saveJobs(jobs: ScheduledJob[]): void {
  setConfig(JOBS_KEY, jobs);
}

/**
 * Scheduled sourcing. Schedules are ALWAYS storable as configuration;
 * they EXECUTE only when RUN_SCHEDULER=true on a continuously hosted
 * backend. When inactive, the UI shows "Configured but inactive" and
 * nothing pretends jobs will run. Scheduled runs reuse the discovery
 * pipeline — same budgets, same guardrails, and the same hard rule:
 * they never contact founders, send email, approve/reject deals, or
 * change HubSpot stages. UNLIKE a manual run, a scheduled run's new
 * candidates are auto-imported AND auto-researched (see autoImportRun
 * above) rather than left for a human to import from the candidate
 * preview — by explicit request, since the firm wants the weekly cadence
 * fully unattended and reviewer-ready. Research reads only public pages
 * already on record (company site, filings, press, accelerator
 * profiles) — it is not "contacting founders" in the sense the hard rule
 * above refers to. They still land in Awaiting Review, same as any
 * import; nothing about disposition, HubSpot, or outreach becomes
 * automatic.
 */

export function listJobs(): ScheduledJob[] {
  return getConfig(JOBS_KEY, z.array(scheduledJobSchema), []);
}

export function schedulerStatus(): { active: boolean; label: string } {
  const active = schedulerEnabled();
  return {
    active,
    label: active
      ? 'Scheduler active — enabled jobs run on cadence.'
      : 'Configured but inactive — RUN_SCHEDULER=false, so schedules are stored configuration only. No job will run automatically.',
  };
}

/**
 * Is this job due at `now`? A job runs at its weekly slot (runDay/runTime
 * in its time zone): it is due once the most recent slot has passed and it
 * has not run since. A biweekly job also needs ~two weeks since its last
 * run (13 days, so a run that happened a little after its slot does not
 * push the next one back a week).
 *
 * A job that has never run waits for the first slot after it was saved.
 * If the server was down at the slot, the job runs at the first check
 * after it comes back — late rather than skipped.
 */
export function isJobDue(job: ScheduledJob, now: number): boolean {
  const slot = latestSlot(now, job);
  // Turned back on after a pause: wait for the first slot after resuming.
  if (job.resumedAt && new Date(job.resumedAt).getTime() >= slot) return false;
  if (job.lastRunAt) {
    const last = new Date(job.lastRunAt).getTime();
    if (last >= slot) return false;
    if (job.cadence === 'biweekly' && now - last < 13 * 24 * 3600_000) return false;
    return true;
  }
  return !job.createdAt || new Date(job.createdAt).getTime() < slot;
}

/** When the job will next start, for display. A job that is due now reports its overdue slot. */
export function nextRunAt(job: ScheduledJob, now: number): string {
  if (isJobDue(job, now)) return new Date(latestSlot(now, job)).toISOString();
  let at = nextSlot(now, job);
  if (job.cadence === 'biweekly' && job.lastRunAt) {
    const last = new Date(job.lastRunAt).getTime();
    while (at - last < 13 * 24 * 3600_000) at = nextSlot(at, job);
  }
  return new Date(at).toISOString();
}

/** The jobs as Settings shows them: stored configuration plus the computed next start. */
export function jobsView(now = Date.now()): (ScheduledJob & { nextRunAt: string | null })[] {
  return listJobs().map((j) => ({ ...j, nextRunAt: j.enabled && j.query ? nextRunAt(j, now) : null }));
}

/**
 * Change when an existing schedule runs, keeping everything else — its
 * sources, its run history, its last-run time. Before this, the only way
 * to change a schedule was to delete it and save a new one.
 */
export function updateJobTiming(id: string, raw: unknown): ScheduledJob {
  const timing = scheduledJobTimingSchema.parse(raw);
  const jobs = listJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) throw Object.assign(new Error('Scheduled job not found.'), { status: 404 });
  const updated = { ...job, ...timing };
  saveJobs(jobs.map((j) => (j.id === id ? updated : j)));
  audit({
    provider: 'system', mode: 'local', action: 'schedule-timing', subject: id, outcome: 'ok',
    detail: `Runs ${WEEKDAYS[timing.runDay]} at ${timing.runTime} ${timing.timeZone} (was ${WEEKDAYS[job.runDay]} at ${job.runTime} ${job.timeZone})`,
  });
  return updated;
}

/**
 * Pause or resume a saved schedule, keeping everything else — sources,
 * filters, day/time, run history. A paused schedule never runs on its own
 * ("Run sourcing now" still works). Resuming waits for the next slot
 * rather than catching up on the ones skipped while paused.
 */
export function setJobEnabled(id: string, enabled: boolean, now = new Date()): ScheduledJob {
  const jobs = listJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) throw Object.assign(new Error('Scheduled job not found.'), { status: 404 });
  if (job.enabled === enabled) return job;
  const updated: ScheduledJob = { ...job, enabled, resumedAt: enabled ? now.toISOString() : job.resumedAt };
  saveJobs(jobs.map((j) => (j.id === id ? updated : j)));
  audit({
    provider: 'system', mode: 'local', action: enabled ? 'schedule-resume' : 'schedule-pause', subject: id, outcome: 'ok',
    detail: enabled
      ? `Resumed — next run ${updated.query ? nextRunAt(updated, now.getTime()) : 'none (no saved search)'}`
      : `Paused — ${job.query?.vertical ?? 'any vertical'} ${job.jobType} will not run on its own until resumed`,
  });
  return updated;
}

export function saveJob(raw: unknown): ScheduledJob {
  const input = scheduledJobSchema.omit({ id: true, lastRunAt: true, lastError: true, createdAt: true, resumedAt: true }).parse(raw);
  const jobs = listJobs();
  const job: ScheduledJob = { ...input, id: store.nextId('job'), lastRunAt: null, lastError: null, createdAt: new Date().toISOString(), resumedAt: null };
  saveJobs([...jobs, job]);
  audit({
    provider: 'system', mode: 'local', action: 'schedule-save', subject: job.id, outcome: 'ok',
    detail: `${job.cadence} ${job.jobType} — ${schedulerEnabled() ? 'scheduler active' : 'Configured but inactive (RUN_SCHEDULER=false)'}`,
  });
  return job;
}

export function deleteJob(id: string): void {
  saveJobs(listJobs().filter((j) => j.id !== id));
}

/**
 * A schedule may select every source the firm wants swept, but a single
 * discovery run is capped at MAX_SOURCES_PER_RUN sources and
 * MAX_RESULTS_PER_RUN results (runDiscovery enforces both). So a job is
 * executed as consecutive batches of at most that many sources, each its
 * own capped run with its own result and API-call budget — every selected
 * source is searched, and a late source is never starved by an early one
 * spending a shared budget.
 *
 * Before this existed, a job saved with more than three sources (or more
 * than twenty results) was rejected by runDiscovery on every tick, before
 * any run row was written — so nothing showed in the run history while
 * "last run" kept advancing.
 */
export function scheduledBatches(query: DiscoveryQuery): DiscoveryQuery[] {
  const batches: DiscoveryQuery[] = [];
  for (let i = 0; i < query.sources.length; i += MAX_SOURCES_PER_RUN) {
    batches.push({
      ...query,
      sources: query.sources.slice(i, i + MAX_SOURCES_PER_RUN),
      maxResults: Math.min(query.maxResults, MAX_RESULTS_PER_RUN),
    });
  }
  return batches;
}

/**
 * Runs every batch of one job, auto-importing each batch's candidates.
 * A batch that throws is retried once with the same budgets; a batch
 * that still fails is recorded and never stops the remaining batches.
 * Returns the runs that completed and why the others did not.
 */
async function executeJob(job: ScheduledJob & { query: DiscoveryQuery }, actor: string): Promise<{ runs: DiscoveryRun[]; errors: string[]; firstError: unknown }> {
  const runType = job.cadence === 'weekly' ? 'scheduled-weekly' : 'scheduled-biweekly';
  const runs: DiscoveryRun[] = [];
  const errors: string[] = [];
  let firstError: unknown = null;
  for (const batch of scheduledBatches(job.query)) {
    let run: DiscoveryRun | null = null;
    try {
      run = await runDiscovery(batch, actor, runType);
    } catch {
      try {
        run = await runDiscovery(batch, `${actor} (retry)`, runType);
      } catch (e) {
        firstError ??= e;
        errors.push(`${batch.sources.join(', ')}: ${(e as Error).message}`);
      }
    }
    if (run) {
      await autoImportRun(run, actor);
      runs.push(run);
    }
  }
  return { runs, errors, firstError };
}

function recordAttempt(jobId: string, at: string | null, errors: string[]): void {
  saveJobs(listJobs().map((j) => (j.id === jobId ? { ...j, lastRunAt: at, lastError: errors.length > 0 ? errors.join(' | ') : null } : j)));
}

/**
 * Administrator-only "Run sourcing now": executes a saved schedule's
 * search immediately instead of waiting for its cadence. Goes through
 * the same `runDiscovery` overlap lock as every other run path, so it
 * cannot collide with a scheduler tick or a manual run in progress.
 * When every batch fails, the first failure is rethrown (with its HTTP
 * status) so the admin sees it rather than an empty success.
 */
export async function runJobNow(jobId: string, actor: string): Promise<{ runs: DiscoveryRun[]; errors: string[] }> {
  const job = listJobs().find((j) => j.id === jobId);
  if (!job) throw Object.assign(new Error('Scheduled job not found.'), { status: 404 });
  if (!job.query) throw Object.assign(new Error('This job has no saved search configuration to run.'), { status: 422 });
  const { runs, errors, firstError } = await executeJob({ ...job, query: job.query }, actor);
  recordAttempt(jobId, runs.length > 0 ? new Date().toISOString() : job.lastRunAt, errors);
  audit({
    provider: 'system', mode: 'local', action: 'schedule-run-now', subject: jobId, outcome: errors.length > 0 ? 'error' : 'ok',
    detail: `Manually triggered by ${actor} outside the normal cadence — ${runs.length} run(s): ${runs.map((r) => r.status).join(', ') || 'none'}${errors.length > 0 ? `; failed: ${errors.join(' | ')}` : ''}`,
  });
  if (runs.length === 0 && firstError) throw firstError;
  return { runs, errors };
}

// ── Execution loop (only started when RUN_SCHEDULER=true) ────────

let running = false; // duplicate-run protection within this process
let timer: ReturnType<typeof setInterval> | null = null;
let firstTick: ReturnType<typeof setTimeout> | null = null;
/** Checks run every 15 minutes, on the quarter hour, so a 6:00 PM schedule starts at 6:00, not up to an hour late. */
const TICK_MS = 15 * 60_000;

export async function tickScheduler(now = Date.now()): Promise<number> {
  if (!schedulerEnabled() || running) return 0;
  running = true;
  let ran = 0;
  try {
    // The weekly stale-deal snapshot (Saturday 9:00 PM Pacific). First in
    // the tick, so it records the queue as it stood at 9:00 — before any
    // sourcing job due in the same tick adds companies. Independent of the
    // sourcing schedules: pausing those does not pause this.
    try {
      maybeTakeWeeklyStaleSnapshot(now);
    } catch (e) {
      audit({ provider: 'system', mode: 'local', action: 'stale-snapshot', subject: 'scheduled', outcome: 'error', detail: (e as Error).message.slice(0, 300) });
    }
    for (const job of listJobs()) {
      if (!job.enabled || !job.query) continue;
      if (!isJobDue(job, now)) continue;
      const { runs, errors } = await executeJob({ ...job, query: job.query }, 'scheduler');
      if (errors.length > 0) {
        audit({ provider: 'system', mode: 'local', action: 'schedule-run', subject: job.id, outcome: 'error', detail: errors.join(' | ') });
      }
      // Stamped per job, as soon as it finishes, so a job's attempt is
      // never lost to a later job in the same tick. lastRunAt advances
      // only when at least one batch actually ran: a job whose every
      // batch failed (another run holding the lock, a source outage)
      // stays due and is retried at the next 15-minute check instead of
      // waiting a full cadence — and lastError says why meanwhile.
      recordAttempt(job.id, runs.length > 0 ? new Date(now).toISOString() : job.lastRunAt, errors);
      if (runs.length > 0) ran += 1;
    }
    // The monthly review digest (step 2 of learning from reviews). Its own
    // failure is recorded on the digest and never stops sourcing jobs.
    try {
      await maybeRunScheduledDigest(new Date(now));
    } catch (e) {
      audit({ provider: 'system', mode: 'local', action: 'review-digest', subject: 'scheduled', outcome: 'error', detail: (e as Error).message.slice(0, 300) });
    }
    // The weekly company status check (acquired / dead companies). It
    // takes minutes, so it runs in the background with its own lock and
    // never holds up this tick or the next scheduled sourcing run.
    void maybeRunWeeklyStatusCheck(new Date(now)).catch((e) => {
      audit({ provider: 'system', mode: 'local', action: 'company-status-check', subject: 'scheduled', outcome: 'error', detail: (e as Error).message.slice(0, 300) });
    });
    // Recompute the Overview KPIs so "KPIs last updated" catches changes
    // that come with time alone (a company turning 14 days stale, the week
    // rolling over) within 15 minutes, not only at the next page load.
    // computeExecutiveKpis records errors itself and never throws.
    computeExecutiveKpis(now);
  } finally {
    running = false;
  }
  return ran;
}

/** Start the loop — call ONLY from the server entrypoint, never from tests. */
export function startScheduler(): void {
  if (!schedulerEnabled() || timer || firstTick) return;
  // Align to the next quarter hour, then check every 15 minutes. One
  // check right away too, so a slot missed while the server was down
  // (e.g. a deploy at 6:00 PM Sunday) runs as soon as it is back.
  void tickScheduler();
  const untilQuarter = TICK_MS - (Date.now() % TICK_MS);
  firstTick = setTimeout(() => {
    firstTick = null;
    void tickScheduler();
    timer = setInterval(() => { void tickScheduler(); }, TICK_MS);
    timer.unref?.();
  }, untilQuarter);
  firstTick.unref?.();
}

/** Stop the loop — used by graceful shutdown so no new tick starts mid-shutdown. */
export function stopScheduler(): void {
  if (firstTick) {
    clearTimeout(firstTick);
    firstTick = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Whether the tick timer is currently running (for /health/ready). */
export function schedulerRunning(): boolean {
  return timer !== null || firstTick !== null;
}

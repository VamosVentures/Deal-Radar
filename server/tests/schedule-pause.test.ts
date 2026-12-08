import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { resetIdempotencyForTests } from '../lib/guard';
import { env } from '../env';
import { setConfig } from '../db/repos/operations';
import { createApp } from '../app';
import { adminAgent } from './testAuth';
import { isJobDue, jobsView, listJobs, runJobNow, setJobEnabled, tickScheduler } from '../services/schedule';
import { discoveryRuns } from '../services/discovery';
import { installFixtureSources, uninstallFixtureSources } from './fixtures/sources';

/**
 * Pausing scheduled sourcing (Andrew, 2026-12-07: turn the automatic runs
 * off through the end of the year, turn them back on by hand in January).
 * A paused schedule keeps its configuration and history; resuming waits
 * for the next slot instead of catching up on the Sundays it skipped.
 */

const t = (iso: string) => new Date(iso).getTime();

/** A Sunday 6 PM Central weekly schedule that last ran Sun 2026-12-06. */
const STORED = {
  id: 'job-1', cadence: 'weekly', jobType: 'incremental-sourcing', enabled: true,
  query: { sources: ['yc'], vertical: 'fintech' }, lastRunAt: '2026-12-07T00:00:00.000Z', lastError: null,
  runDay: 0, runTime: '18:00', timeZone: 'America/Chicago', createdAt: null,
};

beforeEach(() => {
  store.resetForTests();
  resetIdempotencyForTests();
});

describe('pausing and resuming a schedule', () => {
  beforeEach(() => { installFixtureSources(); env.RUN_SCHEDULER = 'true'; });
  afterEach(() => { uninstallFixtureSources(); env.RUN_SCHEDULER = 'false'; });

  it('a paused schedule does not run at its slot, and keeps everything else', async () => {
    setConfig('scheduled-jobs', [STORED]);
    const paused = setJobEnabled('job-1', false, new Date('2026-12-07T18:00:00Z'));
    expect(paused.enabled).toBe(false);
    expect(paused.query?.sources).toEqual(['yc']);
    expect(paused.lastRunAt).toBe(STORED.lastRunAt);
    // Sun 2026-12-13 6 PM CST = 2026-12-14T00:00Z.
    expect(await tickScheduler(t('2026-12-14T00:00:00Z'))).toBe(0);
    expect(discoveryRuns()).toHaveLength(0);
    expect(jobsView(t('2026-12-08T00:00:00Z'))[0].nextRunAt).toBeNull();
  });

  it('resuming waits for the next slot rather than catching up on skipped ones', async () => {
    setConfig('scheduled-jobs', [STORED]);
    setJobEnabled('job-1', false, new Date('2026-12-07T18:00:00Z'));
    // Resumed on Tuesday 2026-01-05: the Sundays it skipped are not run.
    const resumed = setJobEnabled('job-1', true, new Date('2027-01-05T15:00:00Z'));
    expect(resumed.enabled).toBe(true);
    expect(isJobDue(resumed, t('2027-01-05T15:15:00Z'))).toBe(false);
    expect(await tickScheduler(t('2027-01-05T15:15:00Z'))).toBe(0);
    expect(jobsView(t('2027-01-05T15:15:00Z'))[0].nextRunAt).toBe('2027-01-11T00:00:00.000Z');
    // Sun 2027-01-10 6 PM CST: runs.
    expect(await tickScheduler(t('2027-01-11T00:00:00Z'))).toBe(1);
    expect(listJobs()[0].lastRunAt).toBe('2027-01-11T00:00:00.000Z');
  });

  it('"Run sourcing now" still works on a paused schedule', async () => {
    setConfig('scheduled-jobs', [STORED]);
    setJobEnabled('job-1', false);
    const { runs } = await runJobNow('job-1', 'admin');
    expect(runs.length).toBeGreaterThan(0);
    expect(listJobs()[0].enabled).toBe(false);
  });

  it('pausing an already paused schedule changes nothing; unknown ids are 404', () => {
    setConfig('scheduled-jobs', [{ ...STORED, enabled: false }]);
    expect(setJobEnabled('job-1', false).enabled).toBe(false);
    expect(() => setJobEnabled('nope', false)).toThrow(/not found/);
  });

  it('is an administrator action over HTTP', async () => {
    setConfig('scheduled-jobs', [STORED]);
    const app = createApp();
    const agent = await adminAgent(app);
    const res = await agent.post('/api/schedule/job-1/enabled').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
    const list = await agent.get('/api/schedule');
    expect(list.body.jobs[0].enabled).toBe(false);
    expect(list.body.jobs[0].nextRunAt).toBeNull();
    expect((await agent.post('/api/schedule/job-1/enabled').send({ enabled: 'no' })).status).toBe(400);
  });
});

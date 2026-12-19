import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { getDb } from '../db/client';
import { saveCompany, setCompanyMeta } from '../db/repos/companies';
import { computeCompanyKpis } from '../services/executiveKpis';
import {
  CATCH_UP_WINDOW_MS, FIRST_SNAPSHOT_WEEK, getStaleSnapshot, latestSnapshotSlot, listStaleSnapshots,
  maybeTakeWeeklyStaleSnapshot, nextSnapshotAt, staleSnapshotsView,
} from '../services/staleSnapshots';
import type { ImportedCompany } from '../services/imports';

beforeEach(() => store.resetForTests());

const DAY = 86_400_000;
// Saturday 2026-12-19, 9:00 PM PST = Sunday 2026-12-20 05:00 UTC.
const SAT_DEC_19_9PM = Date.parse('2026-12-20T05:00:00.000Z');
// Saturday 2027-01-09, 9:00 PM PST — recording has started by then.
const SAT_JAN_9_9PM = Date.parse('2027-01-10T05:00:00.000Z');

function company(id: string, vertical: string, createdDaysBefore: number, now: number): void {
  const c: ImportedCompany = {
    id, name: `Co ${id}`, oneLiner: 'Pitch', vertical, subcategory: 'Care', stage: 'Seed', city: 'Austin', state: 'TX',
    foundedYear: 2024, teamSize: 3, traction: { level: 5, note: 'x' },
    founders: [{ name: 'Founder One', role: 'CEO', background: 'x' }],
    evidence: [{ claim: 'c', source: 's', url: `https://example.com/${id}`, date: '2026-07-01', type: 'News' }],
    flags: [], imported: true,
  } as ImportedCompany;
  saveCompany(c, { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
  getDb().prepare('UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = ?')
    .run(new Date(now - createdDaysBefore * DAY).toISOString(), id);
}

describe('snapshot slot: Saturday 9:00 PM Pacific', () => {
  it('in winter (PST) the slot is 05:00 UTC Sunday', () => {
    expect(latestSnapshotSlot(SAT_DEC_19_9PM)).toEqual({ id: '2026-12-19', at: SAT_DEC_19_9PM });
    // One minute before: still last week's slot.
    expect(latestSnapshotSlot(SAT_DEC_19_9PM - 60_000).id).toBe('2026-12-12');
    // Mid-week: the previous Saturday.
    expect(latestSnapshotSlot(Date.parse('2026-12-23T18:00:00Z')).id).toBe('2026-12-19');
  });

  it('in summer (PDT) the slot is 04:00 UTC Sunday', () => {
    const satJuly = Date.parse('2026-07-12T04:00:00.000Z'); // Sat 2026-07-11 9:00 PM PDT
    expect(latestSnapshotSlot(satJuly)).toEqual({ id: '2026-07-11', at: satJuly });
  });

  it('the next slot crosses the spring-forward change correctly', () => {
    // Sat 2027-03-06 9 PM PST → next is Sat 2027-03-13 9 PM PDT (DST starts 03-14, so still PST: 05:00 UTC).
    const mar6 = Date.parse('2027-03-07T05:00:00.000Z');
    expect(nextSnapshotAt(mar6)).toBe(Date.parse('2027-03-14T05:00:00.000Z'));
    // Sat 2027-03-13 → Sat 2027-03-20 9 PM PDT = 04:00 UTC.
    expect(nextSnapshotAt(Date.parse('2027-03-14T05:00:00.000Z'))).toBe(Date.parse('2027-03-21T04:00:00.000Z'));
  });
});

describe('weekly stale snapshot', () => {
  it('records the same companies and counts as the Stale Companies card, per vertical', () => {
    company('old-health', 'health', 20, SAT_JAN_9_9PM);
    company('old-fintech', 'fintech', 15, SAT_JAN_9_9PM);
    company('fresh', 'health', 3, SAT_JAN_9_9PM);
    company('old-passed', 'health', 30, SAT_JAN_9_9PM);
    setCompanyMeta('old-passed', { reviewStatus: 'Passed' });

    const snap = maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM);
    const card = computeCompanyKpis(SAT_JAN_9_9PM);
    expect(snap).not.toBeNull();
    expect(snap!.total).toBe(card.stale.total);
    expect(snap!.byVertical).toEqual(card.stale.byVertical);
    expect(snap!.awaitingReviewTotal).toBe(card.awaitingReview.total);
    expect(snap!.total).toBe(2);
    expect(snap!.byVertical).toMatchObject({ health: 1, fintech: 1 });
    expect(snap!.companies.map((c) => c.id).sort()).toEqual(['old-fintech', 'old-health']);
    expect(snap!.scheduledFor).toBe(new Date(SAT_JAN_9_9PM).toISOString());
  });

  it('records each week once, even across repeated checks', () => {
    company('a', 'health', 20, SAT_JAN_9_9PM);
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM)).not.toBeNull();
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM + 15 * 60_000)).toBeNull();
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM + 2 * DAY)).toBeNull();
    expect(listStaleSnapshots()).toHaveLength(1);
    // The next Saturday is a new week.
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM + 7 * DAY)?.id).toBe('2027-01-16');
    expect(listStaleSnapshots().map((s) => s.id)).toEqual(['2027-01-16', '2027-01-09']);
  });

  it('takes nothing before the slot, catches up after a short outage, and skips a week missed by more than a day', () => {
    company('a', 'health', 20, SAT_JAN_9_9PM);
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM - 60_000)?.id).toBe(undefined); // last week's slot is > 24h old
    const late = maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM + 3 * 3_600_000);
    expect(late?.id).toBe('2027-01-09');
    expect(late?.takenAt).toBe(new Date(SAT_JAN_9_9PM + 3 * 3_600_000).toISOString());

    const nextSat = SAT_JAN_9_9PM + 7 * DAY;
    expect(maybeTakeWeeklyStaleSnapshot(nextSat + CATCH_UP_WINDOW_MS + 60_000)).toBeNull();
    expect(getStaleSnapshot('2027-01-16')).toBeNull();
  });

  it('keeps a week\'s company list after a company is removed', () => {
    company('gone', 'health', 20, SAT_JAN_9_9PM);
    maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM);
    getDb().prepare("DELETE FROM companies WHERE id = 'gone'").run();
    expect(getStaleSnapshot('2027-01-09')?.companies.map((c) => c.name)).toEqual(['Co gone']);
  });

  it('the page view shows recorded weeks, today\'s live numbers and the next slot', () => {
    company('a', 'health', 20, SAT_JAN_9_9PM);
    maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM);
    company('b', 'fintech', 20, SAT_JAN_9_9PM);
    const view = staleSnapshotsView(SAT_JAN_9_9PM + DAY);
    expect(view.snapshots.map((s) => s.total)).toEqual([1]);
    expect(view.current.total).toBe(2);
    expect(view.nextSnapshotAt).toBe(new Date(SAT_JAN_9_9PM + 7 * DAY).toISOString());
  });
});

describe('recording starts Saturday January 9, 2027 (after the holiday break)', () => {
  it('records nothing in December, even at the Saturday 9:00 PM slot', () => {
    company('a', 'health', 20, SAT_DEC_19_9PM);
    expect(FIRST_SNAPSHOT_WEEK).toBe('2027-01-09');
    expect(maybeTakeWeeklyStaleSnapshot(SAT_DEC_19_9PM)).toBeNull();
    expect(maybeTakeWeeklyStaleSnapshot(SAT_DEC_19_9PM + 7 * DAY)).toBeNull(); // Sat Dec 26
    expect(listStaleSnapshots()).toEqual([]);
  });

  it('skips Saturday January 2 and records January 9 at 9:00 PM Pacific as the first week', () => {
    company('a', 'health', 20, SAT_DEC_19_9PM);
    expect(maybeTakeWeeklyStaleSnapshot(Date.parse('2027-01-03T05:00:00.000Z'))).toBeNull(); // Sat Jan 2
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM - 60_000)).toBeNull();
    expect(maybeTakeWeeklyStaleSnapshot(SAT_JAN_9_9PM)?.id).toBe('2027-01-09');
    expect(listStaleSnapshots().map((s) => s.id)).toEqual(['2027-01-09']);
  });

  it('until then, the page shows January 9 as the first snapshot', () => {
    for (const before of [SAT_DEC_19_9PM - DAY, Date.parse('2027-01-03T06:00:00.000Z')]) {
      const view = staleSnapshotsView(before);
      expect(view.nextSnapshotAt).toBe('2027-01-10T05:00:00.000Z');
      expect(view.firstSnapshotWeek).toBe('2027-01-09');
    }
    // After it, the ordinary next Saturday.
    expect(staleSnapshotsView(SAT_JAN_9_9PM + 3_600_000).nextSnapshotAt).toBe('2027-01-17T05:00:00.000Z');
  });
});

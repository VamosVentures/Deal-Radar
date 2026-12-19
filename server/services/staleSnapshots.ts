import { getDb } from '../db/client';
import { schedulerEnabled } from '../env';
import { audit } from '../lib/guard';
import { staleCompaniesNow } from './executiveKpis';
import type { StaleSnapshot, StaleSnapshotCompany, StaleSnapshotSummary, StaleSnapshotsView } from '../../shared/staleSnapshots';

/**
 * Weekly stale-deal snapshots (Andrew, 2026-12-18).
 *
 * Every Saturday at 9:00 PM Pacific, record how many companies are stale —
 * in the Awaiting Review queue with no human review in 14+ days, the exact
 * rule behind the Overview's Stale Companies card (staleCompaniesNow) —
 * per vertical, plus which companies they were. Nothing else in the app
 * keeps this history: the card is computed live, and re-reviewing a
 * company overwrites its last-review date, so past weeks cannot be
 * rebuilt afterwards. Recording starts with the first Saturday after this
 * ships; there are no estimated past weeks (Andrew's choice).
 *
 * Taken from the scheduler's 15-minute check (tickScheduler), which runs
 * whenever RUN_SCHEDULER=true — independent of the sourcing schedules, so
 * pausing those does not pause this. 9:00 PM Pacific falls on a quarter
 * hour, so the snapshot is normally taken at 9:00 PM exactly.
 */

export const SNAPSHOT_TIME_ZONE = 'America/Los_Angeles';
export const SNAPSHOT_WEEKDAY = 6; // Saturday (0 = Sunday)
export const SNAPSHOT_HOUR = 21; // 9:00 PM
/**
 * A slot missed while the server was down (a deploy, a restart) is still
 * taken if the server is back within this window, and the record keeps
 * both the scheduled and actual time. Later than that, the week is left
 * empty rather than recorded with mid-week numbers under Saturday's date.
 */
export const CATCH_UP_WINDOW_MS = 24 * 3_600_000;
/**
 * The first week recorded (Andrew, 2026-12-18): nobody touches the Radar
 * over the holiday break and no deals are added, so recording starts with
 * Saturday 2027-01-09, the end of the team's first week back (Andrew chose
 * it over Jan 2, which would only record the holiday state). Week ids
 * compare as dates (YYYY-MM-DD).
 */
export const FIRST_SNAPSHOT_WEEK = '2027-01-09';

function zonedParts(ms: number): { y: number; m: number; d: number; weekday: number; hour: number; minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: SNAPSHOT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), weekday, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** A wall-clock time in Pacific time, as epoch ms (handles PST/PDT). */
function pacificToUtc(y: number, m: number, d: number, hour: number): number {
  let guess = Date.UTC(y, m - 1, d, hour);
  for (let i = 0; i < 2; i += 1) {
    const p = zonedParts(guess);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute);
    guess -= asUtc - Date.UTC(y, m - 1, d, hour);
  }
  return guess;
}

/** The most recent Saturday 9:00 PM Pacific at or before `now`, with its week id (that Saturday's date). */
export function latestSnapshotSlot(now: number): { id: string; at: number } {
  const p = zonedParts(now);
  let daysBack = (p.weekday - SNAPSHOT_WEEKDAY + 7) % 7;
  if (daysBack === 0 && p.hour < SNAPSHOT_HOUR) daysBack = 7;
  // Calendar arithmetic on the Pacific date (Date.UTC normalizes day underflow).
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d - daysBack));
  const y = day.getUTCFullYear();
  const m = day.getUTCMonth() + 1;
  const d = day.getUTCDate();
  const id = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { id, at: pacificToUtc(y, m, d, SNAPSHOT_HOUR) };
}

/** The next Saturday 9:00 PM Pacific strictly after `now`. */
export function nextSnapshotAt(now: number): number {
  const { id: latest } = latestSnapshotSlot(now);
  // Before recording starts, the next snapshot is the first one.
  const id = latest < FIRST_SNAPSHOT_WEEK ? previousWeekId(FIRST_SNAPSHOT_WEEK) : latest;
  const [y, m, d] = id.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 7));
  return pacificToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), SNAPSHOT_HOUR);
}

function previousWeekId(id: string): string {
  const [y, m, d] = id.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10);
}

interface SnapshotRow {
  id: string; scheduled_for: string; taken_at: string; total: number; by_vertical_json: string;
  unassigned: number; awaiting_review_total: number; companies_json: string;
}

function toSummary(r: SnapshotRow): StaleSnapshotSummary {
  return {
    id: r.id, scheduledFor: r.scheduled_for, takenAt: r.taken_at, total: r.total,
    byVertical: JSON.parse(r.by_vertical_json) as Record<string, number>,
    unassigned: r.unassigned, awaitingReviewTotal: r.awaiting_review_total,
  };
}

/** Record this week's snapshot now, under the given slot. Returns null if that week is already recorded. */
export function takeStaleSnapshot(slot: { id: string; at: number }, now: number = Date.now()): StaleSnapshot | null {
  const db = getDb();
  const { awaitingReviewTotal, stale, breakdown } = staleCompaniesNow(now);
  const names = new Map(
    (db.prepare("SELECT id, name FROM companies WHERE status = 'active'").all() as { id: string; name: string }[])
      .map((r) => [r.id, r.name]),
  );
  const companies: StaleSnapshotCompany[] = stale
    .map((c) => ({ id: c.id, name: names.get(c.id) ?? c.id, vertical: c.vertical, lastTouchAt: c.lastTouchAt }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const snapshot: StaleSnapshot = {
    id: slot.id,
    scheduledFor: new Date(slot.at).toISOString(),
    takenAt: new Date(now).toISOString(),
    total: breakdown.total,
    byVertical: breakdown.byVertical,
    unassigned: breakdown.unassigned,
    awaitingReviewTotal,
    companies,
  };
  // INSERT OR IGNORE + the week-id primary key: two overlapping checks (or
  // a restart mid-tick) can never record the same week twice.
  const result = db.prepare(`
    INSERT OR IGNORE INTO stale_snapshots
      (id, scheduled_for, taken_at, total, by_vertical_json, unassigned, awaiting_review_total, companies_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshot.id, snapshot.scheduledFor, snapshot.takenAt, snapshot.total, JSON.stringify(snapshot.byVertical),
    snapshot.unassigned, snapshot.awaitingReviewTotal, JSON.stringify(snapshot.companies),
  );
  return Number(result.changes) > 0 ? snapshot : null;
}

/**
 * Called from every scheduler check. Takes this week's snapshot once the
 * Saturday 9:00 PM Pacific slot has passed, if it is not recorded yet and
 * the slot is within the catch-up window.
 */
export function maybeTakeWeeklyStaleSnapshot(now: number = Date.now()): StaleSnapshot | null {
  const slot = latestSnapshotSlot(now);
  if (slot.id < FIRST_SNAPSHOT_WEEK) return null;
  if (now - slot.at > CATCH_UP_WINDOW_MS) return null;
  const exists = getDb().prepare('SELECT 1 FROM stale_snapshots WHERE id = ?').get(slot.id);
  if (exists) return null;
  const snapshot = takeStaleSnapshot(slot, now);
  if (snapshot) {
    audit({
      provider: 'system', mode: 'local', action: 'stale-snapshot', subject: snapshot.id, outcome: 'ok',
      detail: `Weekly stale snapshot: ${snapshot.total} stale of ${snapshot.awaitingReviewTotal} awaiting review`
        + `${now - slot.at > 30 * 60_000 ? ` (taken late, at ${snapshot.takenAt})` : ''}`,
    });
  }
  return snapshot;
}

export function listStaleSnapshots(): StaleSnapshotSummary[] {
  return (getDb().prepare('SELECT * FROM stale_snapshots ORDER BY id DESC').all() as unknown as SnapshotRow[]).map(toSummary);
}

export function getStaleSnapshot(id: string): StaleSnapshot | null {
  const row = getDb().prepare('SELECT * FROM stale_snapshots WHERE id = ?').get(id) as unknown as SnapshotRow | undefined;
  if (!row) return null;
  return { ...toSummary(row), companies: JSON.parse(row.companies_json) as StaleSnapshotCompany[] };
}

export function staleSnapshotsView(now: number = Date.now()): StaleSnapshotsView {
  const { awaitingReviewTotal, breakdown } = staleCompaniesNow(now);
  return {
    snapshots: listStaleSnapshots(),
    current: { total: breakdown.total, byVertical: breakdown.byVertical, unassigned: breakdown.unassigned, awaitingReviewTotal },
    nextSnapshotAt: new Date(nextSnapshotAt(now)).toISOString(),
    firstSnapshotWeek: FIRST_SNAPSHOT_WEEK,
    schedulerActive: schedulerEnabled(),
  };
}

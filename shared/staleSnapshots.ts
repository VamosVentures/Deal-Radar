/**
 * Weekly stale-deal snapshots (Andrew, 2026-12-18) — see
 * server/services/staleSnapshots.ts for when and how they are taken.
 */

export interface StaleSnapshotCompany {
  id: string;
  name: string;
  vertical: string;
  /** Last human review, or discovery/creation when never reviewed. */
  lastTouchAt: string;
}

export interface StaleSnapshotSummary {
  /** The Saturday (Pacific) this week's snapshot belongs to, YYYY-MM-DD. */
  id: string;
  /** That Saturday, 9:00 PM Pacific, as a UTC ISO timestamp. */
  scheduledFor: string;
  /** When it was actually recorded (normally within 15 minutes of scheduledFor). */
  takenAt: string;
  total: number;
  /** The 5 core verticals, zero-count ones included. */
  byVertical: Record<string, number>;
  unassigned: number;
  /** The whole Awaiting Review queue that night — Stale is the part of it untouched 14+ days. */
  awaitingReviewTotal: number;
}

export interface StaleSnapshot extends StaleSnapshotSummary {
  companies: StaleSnapshotCompany[];
}

export interface StaleSnapshotsView {
  /** Newest first. */
  snapshots: StaleSnapshotSummary[];
  /** The same numbers computed right now — live, not recorded. */
  current: Omit<StaleSnapshotSummary, 'id' | 'scheduledFor' | 'takenAt'>;
  /** The next Saturday 9:00 PM Pacific, as UTC ISO — never before the first recorded week. */
  nextSnapshotAt: string;
  /** The first week ever recorded (YYYY-MM-DD, a Saturday); nothing is recorded before it. */
  firstSnapshotWeek: string;
  /** False where RUN_SCHEDULER is off (local development): no snapshot is ever taken there. */
  schedulerActive: boolean;
}

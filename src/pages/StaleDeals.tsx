import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../components/ui';
import { ErrorNote } from '../components/Modal';
import { api } from '../lib/api';
import { CORE_VERTICAL_IDS, verticalById } from '../data/taxonomy';
import type { StaleSnapshot, StaleSnapshotsView } from '../../shared/staleSnapshots';

/** Saturday's date as the week label — the id is already that date in Pacific time, so format it without shifting zones. */
function fmtWeek(id: string): string {
  const [y, m, d] = id.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function fmtPacific(iso: string): string {
  return `${new Date(iso).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles',
  })} PT`;
}

function daysSince(iso: string, from: string): number {
  return Math.floor((new Date(from).getTime() - new Date(iso).getTime()) / 86_400_000);
}

function Change({ now, prev }: { now: number; prev: number | undefined }) {
  if (prev === undefined) return <span className="text-slate-mid">—</span>;
  const diff = now - prev;
  if (diff === 0) return <span className="text-slate-mid">0</span>;
  // More stale deals is the bad direction.
  return <span className={diff > 0 ? 'text-alerta' : 'text-verde'}>{diff > 0 ? `+${diff}` : diff}</span>;
}

/**
 * Stale Deals: the weekly record of stale companies per vertical (Andrew,
 * 2026-12-18). One row per Saturday 9:00 PM Pacific snapshot, newest
 * first, under a live "right now" row. Click a week to see which
 * companies were stale that night. See server/services/staleSnapshots.ts.
 */
export function StaleDeals() {
  const [view, setView] = useState<StaleSnapshotsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, StaleSnapshot | 'error'>>({});

  useEffect(() => {
    api.overview.staleSnapshots()
      .then((v) => { setView(v); setError(null); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Request failed.'));
  }, []);

  const toggle = (id: string) => {
    setOpen((cur) => (cur === id ? null : id));
    if (!details[id]) {
      api.overview.staleSnapshot(id)
        .then((s) => setDetails((d) => ({ ...d, [id]: s })))
        .catch(() => setDetails((d) => ({ ...d, [id]: 'error' })));
    }
  };

  const verticals = CORE_VERTICAL_IDS.map((id) => verticalById(id));
  const showUnassigned = !!view && (view.current.unassigned > 0 || view.snapshots.some((s) => s.unassigned > 0));
  const colCount = 1 + verticals.length + (showUnassigned ? 1 : 0) + 3;
  const th = 'pb-1.5 pr-3 text-right font-semibold last:pr-0';
  const td = 'py-2 pr-3 text-right font-mono tabular-nums last:pr-0';

  return (
    <div>
      <PageHeader
        eyebrow="Stale tracking"
        title="Stale deals by week"
        blurb="Every Saturday at 9:00 PM Pacific, Deal Radar records how many companies in the Awaiting Review queue have gone 14 or more days without a review by a team member: the same rule as the Stale Companies KPI on the Overview."
      />

      {error && <ErrorNote message="Stale history unavailable." hint={error} />}
      {!view && !error && <div className="py-6 text-sm text-slate-mid" role="status">Loading…</div>}

      {view && (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-[10px] uppercase tracking-wider text-slate-mid">
            <span>{view.snapshots.length === 0 ? 'First snapshot' : 'Next snapshot'}: <span className="text-ink">{fmtPacific(view.nextSnapshotAt)}</span></span>
            <span>{view.snapshots.length} week{view.snapshots.length === 1 ? '' : 's'} recorded</span>
          </div>

          {!view.schedulerActive && (
            <div className="mb-4 border border-marigold/40 border-l-[3px] border-l-marigold bg-marigold-soft px-4 py-3 text-sm">
              <span className="font-semibold text-marigold">Snapshots aren't taken on this server.</span>{' '}
              The scheduler is off here (RUN_SCHEDULER is not set), so no week is recorded. The live Deal Radar takes them.
            </div>
          )}

          <div className="overflow-x-auto border border-line bg-panel px-4 py-3">
            <table className="w-full min-w-[600px] text-sm">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[10px] uppercase tracking-widest text-slate-mid">
                  <th className="pb-1.5 pr-3 font-semibold">Week (Saturday)</th>
                  {verticals.map((v) => <th key={v.id} className={th} title={v.name}>{v.short}</th>)}
                  {showUnassigned && <th className={th}>Unassigned</th>}
                  <th className={th}>Total stale</th>
                  <th className={th} title="The whole Awaiting Review queue that night">Awaiting</th>
                  <th className={th} title="Total stale compared with the week before">Change</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-line/60 bg-paper/60 italic text-slate-mid">
                  <td className="py-2 pr-3" title="Computed now; not part of the weekly record">Right now (live)</td>
                  {verticals.map((v) => <td key={v.id} className={td}>{view.current.byVertical[v.id] ?? 0}</td>)}
                  {showUnassigned && <td className={td}>{view.current.unassigned}</td>}
                  <td className={`${td} font-semibold`}>{view.current.total}</td>
                  <td className={td}>{view.current.awaitingReviewTotal}</td>
                  <td className={td}><Change now={view.current.total} prev={view.snapshots[0]?.total} /></td>
                </tr>
                {view.snapshots.length === 0 && (
                  <tr>
                    <td colSpan={colCount} className="py-4 text-center text-xs text-slate-mid">
                      No weeks recorded yet. Recording starts {fmtPacific(view.nextSnapshotAt)}.
                    </td>
                  </tr>
                )}
                {view.snapshots.map((s, i) => {
                  const isOpen = open === s.id;
                  const detail = details[s.id];
                  const late = new Date(s.takenAt).getTime() - new Date(s.scheduledFor).getTime() > 30 * 60_000;
                  return (
                    <Fragment key={s.id}>
                      <tr
                        className="cursor-pointer border-b border-line/60 text-ink hover:bg-paper"
                        onClick={() => toggle(s.id)}
                        aria-expanded={isOpen}
                      >
                        <td className="py-2 pr-3">
                          <button type="button" className="text-left hover:underline" aria-label={`Week of ${fmtWeek(s.id)}: show stale companies`}>
                            <span className="mr-1.5 inline-block w-3 text-slate-mid">{isOpen ? '▾' : '▸'}</span>
                            {fmtWeek(s.id)}
                          </button>
                          {late && (
                            <span className="ml-[18px] block font-mono text-[9px] uppercase tracking-wider text-marigold" title={`Server was down at 9:00 PM; recorded ${fmtPacific(s.takenAt)}`}>
                              taken late
                            </span>
                          )}
                        </td>
                        {verticals.map((v) => <td key={v.id} className={td}>{s.byVertical[v.id] ?? 0}</td>)}
                        {showUnassigned && <td className={td}>{s.unassigned}</td>}
                        <td className={`${td} font-semibold`}>{s.total}</td>
                        <td className={td}>{s.awaitingReviewTotal}</td>
                        <td className={td}><Change now={s.total} prev={view.snapshots[i + 1]?.total} /></td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-line/60 bg-paper/60">
                          <td colSpan={colCount} className="px-6 py-3">
                            {!detail && <span className="text-xs text-slate-mid">Loading…</span>}
                            {detail === 'error' && <span className="text-xs text-alerta">Could not load this week's companies.</span>}
                            {detail && detail !== 'error' && detail.companies.length === 0 && (
                              <span className="text-xs text-slate-mid">No companies were stale that week.</span>
                            )}
                            {detail && detail !== 'error' && detail.companies.length > 0 && (
                              <ul className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-3">
                                {detail.companies.map((c) => (
                                  <li key={c.id} className="flex items-baseline justify-between gap-2">
                                    <Link to={`/companies?c=${encodeURIComponent(c.id)}`} title={c.name} className="truncate text-ink hover:underline">{c.name}</Link>
                                    <span className="shrink-0 font-mono text-[10px] text-slate-mid" title="Days since last review (or since discovery, if never reviewed), as of that night">
                                      {verticalById(c.vertical).short} · {daysSince(c.lastTouchAt, s.scheduledFor)}d
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

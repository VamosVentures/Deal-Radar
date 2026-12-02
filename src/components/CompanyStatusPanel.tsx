import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type CompanyStatusView } from '../lib/api';
import { DEMO_MODE } from '../lib/demoMode';

/**
 * Settings → Acquired & inactive companies. The weekly company status
 * check (review digest proposal approved 2026-12-01: "do not include
 * acquired or dead companies"). Excluded companies are disqualified —
 * hidden from the ranking, High-Fit and All Deals, never deleted — and a
 * reviewer can keep any of them with one click.
 */
export function CompanyStatusPanel() {
  const [view, setView] = useState<CompanyStatusView | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api.companyStatus.get().then(setView).catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load the status check.'));
  }, []);
  useEffect(load, [load]);
  // While a check runs, refresh every few seconds so progress shows.
  useEffect(() => {
    if (!view?.running) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [view?.running, load]);

  const start = async () => {
    setErr(null);
    try { await api.companyStatus.run(); load(); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not start the check.'); }
  };
  const keep = async (id: string) => {
    setErr(null);
    try { await api.companyStatus.keep(id); load(); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not keep the company.'); }
  };

  const last = view?.last;
  return (
    <section className="mt-6 border border-line bg-panel p-4" data-testid="company-status-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-display text-base font-semibold text-ink">Acquired &amp; inactive companies</h2>
        <button
          onClick={start}
          disabled={!!view?.running || DEMO_MODE}
          className="ml-auto rounded-[2px] border border-line bg-panel px-3 py-1.5 text-xs font-semibold hover:border-marigold hover:text-marigold disabled:opacity-50"
        >
          {view?.running ? `Checking… ${view.running.checked} done` : 'Check now'}
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-slate-mid">
        Once a week every company still in review is checked. A YC company the YC directory lists as Acquired, Inactive or Public,
        or a company whose website is down or parked on two checks at least {view?.websiteDeadAfterDays ?? 3} days apart, is disqualified:
        hidden from the ranking, the High-Fit count and All Deals (see it with &ldquo;Show disqualified&rdquo;), never deleted. A website
        exclusion lifts by itself when the site comes back. Companies already Passed or Synced to HubSpot are left alone.
      </p>
      {err && <p className="mt-2 text-xs text-alerta">{err}</p>}
      {last && (
        <p className="mt-2 text-xs text-slate-mid">
          Last check {last.finishedAt ? last.finishedAt.slice(0, 16).replace('T', ' ') : 'did not finish'} UTC ({last.actor}): {last.checked} checked,
          {' '}{last.excluded.length} newly excluded, {last.restored.length} restored, {last.websiteFailing} with a website down for the first time (re-checked before excluding){last.errors ? `, ${last.errors} errors` : ''}.
        </p>
      )}
      {view && view.excluded.length > 0 && (
        <ul className="mt-2 space-y-1.5" data-testid="company-status-excluded">
          {view.excluded.map((x) => (
            <li key={x.id} className="flex flex-wrap items-start gap-2 border border-line bg-paper px-3 py-2 text-xs">
              <span className="min-w-0 flex-1"><span className="font-semibold text-ink">{x.name}</span> — {x.reason.replace(/^Acquired or inactive —\s*/, '')}</span>
              <button onClick={() => keep(x.id)} className="shrink-0 rounded-[2px] border border-line px-2 py-1 font-semibold hover:border-verde hover:text-verde" title="Restore it and never exclude it automatically again">
                Keep this company
              </button>
            </li>
          ))}
        </ul>
      )}
      {view && view.excluded.length === 0 && last && <p className="mt-2 text-xs text-slate-mid">No companies are currently excluded by this check.</p>}
    </section>
  );
}

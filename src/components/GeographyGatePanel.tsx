import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type GeographyGateView } from '../lib/api';
import { DEMO_MODE } from '../lib/demoMode';

/**
 * Settings → Outside US / LatAm companies (Andrew, 2026-12-09). Companies
 * known to be outside the US and Latin America never enter the Radar;
 * ones already in it, or placed abroad by research after they came in,
 * are disqualified — hidden, never deleted, HubSpot untouched. A reviewer
 * can keep one the rule got wrong. See server/services/geographyGate.ts.
 */
export function GeographyGatePanel() {
  const [view, setView] = useState<GeographyGateView | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api.geographyGate.get().then(setView).catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load the list.'));
  }, []);
  useEffect(load, [load]);

  const keep = async (id: string) => {
    setErr(null);
    try { await api.geographyGate.keep(id); load(); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not keep the company.'); }
  };

  return (
    <section className="mt-6 border border-line bg-panel p-4" data-testid="geography-gate-panel">
      <h2 className="font-display text-base font-semibold text-ink">Outside US / LatAm companies</h2>
      <p className="mt-1 text-xs leading-relaxed text-slate-mid">
        Companies located outside the US and Latin America are not added to the Radar: sourcing runs reject them, and email and
        spreadsheet imports drop them before they reach the review queue. A company already in the Radar, or one research later
        places abroad, is disqualified: hidden from All Deals (see it with &ldquo;Show disqualified&rdquo;), the Top 10 lists and the
        High-Fit count, never deleted, and nothing changes in HubSpot. A company whose location is unknown is let in. If the
        location is wrong, keep the company: it is restored and never disqualified for its location again.
      </p>
      {err && <p className="mt-2 text-xs text-alerta">{err}</p>}
      {view && view.excluded.length > 0 && (
        <ul className="mt-2 space-y-1.5" data-testid="geography-gate-excluded">
          {view.excluded.map((x) => (
            <li key={x.id} className="flex flex-wrap items-start gap-2 border border-line bg-paper px-3 py-2 text-xs">
              <span className="min-w-0 flex-1"><span className="font-semibold text-ink">{x.name}</span> — {x.reason.replace(/^Outside US \/ LatAm —\s*/, '')}</span>
              <button
                onClick={() => keep(x.id)}
                disabled={DEMO_MODE}
                className="shrink-0 rounded-[2px] border border-line px-2 py-1 font-semibold hover:border-verde hover:text-verde disabled:opacity-50"
                title="Restore it and never disqualify it for its location again"
              >
                Keep this company
              </button>
            </li>
          ))}
        </ul>
      )}
      {view && view.excluded.length === 0 && <p className="mt-2 text-xs text-slate-mid">No companies are currently disqualified for their location.</p>}
      {view && view.kept.length > 0 && (
        <p className="mt-2 text-xs text-slate-mid">
          Kept despite their location: {view.kept.map((k) => `${k.name} (by ${k.by})`).join(', ')}.
        </p>
      )}
    </section>
  );
}

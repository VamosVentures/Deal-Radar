import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { DEMO_MODE } from '../lib/demoMode';
import {
  DIGEST_LEVER_LABELS,
  type DigestPreview,
  type DigestProposal,
  type ProposalStatus,
  type ReviewDigest,
} from '../../shared/reviewDigest';

/**
 * Settings → Learning from reviews. Step 2 of "learn from reviews"
 * (Andrew, 2026-12-01): a monthly Claude digest of the team's decisions
 * that PROPOSES changes. Nothing here changes scoring or sourcing — an
 * approved proposal goes on a list that is implemented, tested and
 * deployed separately.
 */
export function ReviewDigestPanel() {
  const [digests, setDigests] = useState<ReviewDigest[] | null>(null);
  const [approved, setApproved] = useState<DigestProposal[]>([]);
  const [schedule, setSchedule] = useState<string>('');
  const [preview, setPreview] = useState<DigestPreview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'run' | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api.reviewDigest.list()
      .then((r) => { setDigests(r.digests); setApproved(r.approved); setSchedule(r.schedule.label); })
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load review digests.'));
  }, []);
  useEffect(load, [load]);

  const startPreview = async () => {
    setBusy('preview'); setErr(null); setPreview(null);
    try { setPreview(await api.reviewDigest.preview()); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Preview failed.'); } finally { setBusy(null); }
  };
  const run = async () => {
    setBusy('run'); setErr(null);
    try { await api.reviewDigest.run(); setPreview(null); load(); } catch (e) { setErr(e instanceof ApiError ? e.message : 'The digest failed.'); } finally { setBusy(null); }
  };
  const decide = async (p: DigestProposal, status: ProposalStatus, note?: string) => {
    setErr(null);
    try { await api.reviewDigest.decide(p.id, status, note); load(); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save the decision.'); }
  };

  const nothingToRead = preview && preview.counts.radarNotes + preview.counts.radarDecisions + preview.counts.hubspotDecisions === 0;

  return (
    <section className="mt-6 border border-line bg-panel p-4" data-testid="review-digest-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-display text-base font-semibold text-ink">Learning from reviews</h2>
        <button
          onClick={startPreview}
          disabled={busy !== null || DEMO_MODE}
          className="ml-auto rounded-[2px] border border-line bg-panel px-3 py-1.5 text-xs font-semibold hover:border-marigold hover:text-marigold disabled:opacity-50"
          data-testid="review-digest-preview"
        >
          {busy === 'preview' ? 'Checking what to read…' : 'Run digest now'}
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-slate-mid">
        Claude reads the team&apos;s recent decisions — internal notes, Add to HubSpot decisions, and HubSpot deal decisions with
        their pass reasons — and proposes changes to search terms, sources, filters and Fit Score weights. Founder identity is never read.
        Nothing changes until you approve a proposal; approved ones are implemented and deployed separately. {schedule}
      </p>

      {preview && (
        <div className="mt-3 rounded-[2px] border border-marigold/50 bg-paper p-3 text-xs" data-testid="review-digest-confirm">
          <p className="text-ink">
            Period {preview.periodFrom.slice(0, 10)} to {preview.periodTo.slice(0, 10)}: {preview.counts.radarNotes} internal note{preview.counts.radarNotes === 1 ? '' : 's'},{' '}
            {preview.counts.radarDecisions} Deal Radar decision{preview.counts.radarDecisions === 1 ? '' : 's'}, {preview.counts.hubspotDecisions} HubSpot decision{preview.counts.hubspotDecisions === 1 ? '' : 's'}
            {preview.counts.omitted > 0 && ` (${preview.counts.omitted} left out to fit the request size)`}.
          </p>
          {preview.counts.hubspotSkipped && <p className="mt-1 text-alerta">HubSpot not read: {preview.counts.hubspotSkipped}</p>}
          <p className="mt-1 text-slate-mid">
            {nothingToRead
              ? 'Nothing to read — running now records an empty digest and makes no AI call.'
              : `One ${preview.model} call, at most $${preview.maxCostUsd.toFixed(2)} (usually less).`}
          </p>
          {!preview.aiAvailable && !nothingToRead && <p className="mt-1 text-alerta">{preview.aiUnavailableReason}</p>}
          <div className="mt-2 flex gap-2">
            <button
              onClick={run}
              disabled={busy !== null || (!preview.aiAvailable && !nothingToRead)}
              className="rounded-[2px] bg-ink px-3 py-1.5 text-xs font-semibold text-paper disabled:opacity-50"
              data-testid="review-digest-run"
            >
              {busy === 'run' ? 'Running… (about a minute)' : nothingToRead ? 'Record empty digest' : `Run — up to $${preview.maxCostUsd.toFixed(2)}`}
            </button>
            <button onClick={() => setPreview(null)} disabled={busy !== null} className="rounded-[2px] border border-line px-3 py-1.5 text-xs font-semibold">Cancel</button>
          </div>
        </div>
      )}

      {err && <p className="mt-2 text-xs text-alerta">{err}</p>}

      {approved.length > 0 && (
        <div className="mt-4" data-testid="review-digest-approved">
          <h3 className="font-mono text-[11px] font-bold uppercase tracking-widest text-marigold">Approved — waiting to be implemented ({approved.length})</h3>
          <ul className="mt-1.5 space-y-1.5">
            {approved.map((p) => (
              <li key={p.id} className="flex flex-wrap items-start gap-2 border border-line bg-paper px-3 py-2 text-xs">
                <span className="min-w-0 flex-1"><span className="font-semibold text-ink">{p.title}</span> — {p.change}</span>
                <button onClick={() => decide(p, 'implemented')} className="shrink-0 rounded-[2px] border border-line px-2 py-1 font-semibold hover:border-verde hover:text-verde">Mark implemented</button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {digests && digests.length === 0 && (
        <p className="mt-3 text-xs text-slate-mid">No digests yet. The first one reads the last 30 days.</p>
      )}
      {digests && digests.map((d, i) => (
        <DigestCard key={d.id} d={d} open={i === 0} onDecide={decide} />
      ))}
    </section>
  );
}

function DigestCard({ d, open, onDecide }: { d: ReviewDigest; open: boolean; onDecide: (p: DigestProposal, s: ProposalStatus, note?: string) => void }) {
  const c = d.counts;
  return (
    <details open={open} className="mt-3 border border-line bg-paper p-3" data-testid="review-digest-card">
      <summary className="cursor-pointer text-xs">
        <span className="font-semibold text-ink">{d.createdAt.slice(0, 10)}</span>
        {' · '}{d.trigger === 'scheduled' ? 'monthly' : `run by ${d.triggeredBy ?? 'admin'}`}
        {' · '}<span className={d.status === 'error' ? 'text-alerta' : d.status === 'skipped' ? 'text-slate-mid' : 'text-verde'}>{d.status === 'ok' ? `${d.proposals.length} proposal${d.proposals.length === 1 ? '' : 's'}` : d.status}</span>
        {' · '}<span className="text-slate-mid">{c.radarNotes} notes, {c.radarDecisions} Radar + {c.hubspotDecisions} HubSpot decisions{c.omitted ? `, ${c.omitted} left out` : ''}{d.costUsd != null ? `, $${d.costUsd.toFixed(2)}` : ''}</span>
      </summary>
      {d.error && <p className={`mt-2 text-xs ${d.status === 'error' ? 'text-alerta' : 'text-slate-mid'}`}>{d.error}</p>}
      {c.hubspotSkipped && <p className="mt-1 text-xs text-slate-mid">HubSpot not read: {c.hubspotSkipped}</p>}
      {d.summary && <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-ink">{d.summary}</p>}
      {d.themes.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-slate-mid">
          {d.themes.map((t) => <li key={t.theme}><span className="font-semibold text-ink">{t.theme}</span> ({t.count}){t.detail ? ` — ${t.detail}` : ''}</li>)}
        </ul>
      )}
      {d.dataNotes && <p className="mt-2 text-xs italic text-slate-mid">{d.dataNotes}</p>}
      <div className="mt-2 space-y-2">
        {d.proposals.map((p) => <ProposalCard key={p.id} p={p} onDecide={onDecide} />)}
      </div>
    </details>
  );
}

function ProposalCard({ p, onDecide }: { p: DigestProposal; onDecide: (p: DigestProposal, s: ProposalStatus, note?: string) => void }) {
  const [note, setNote] = useState('');
  return (
    <div className="border border-line bg-panel p-2.5 text-xs" data-testid="review-digest-proposal">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded-[2px] bg-paper px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-slate-mid">{DIGEST_LEVER_LABELS[p.lever]}</span>
        <span className="font-semibold text-ink">{p.title}</span>
        <span className="text-slate-mid">· {p.confidence} confidence · {p.supportingDecisions} supporting decision{p.supportingDecisions === 1 ? '' : 's'}</span>
      </div>
      <p className="mt-1 text-ink"><span className="font-semibold">Change:</span> {p.change}</p>
      <p className="mt-1 text-slate-mid">{p.rationale}</p>
      {p.evidence.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-slate-mid">{p.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>
      )}
      {p.status === 'proposed' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note" maxLength={1000}
            className="min-w-[12rem] flex-1 rounded-[2px] border border-line bg-panel px-2 py-1" />
          <button onClick={() => onDecide(p, 'approved', note)} className="rounded-[2px] border border-verde px-2 py-1 font-semibold text-verde" data-testid="proposal-approve">Approve</button>
          <button onClick={() => onDecide(p, 'rejected', note)} className="rounded-[2px] border border-line px-2 py-1 font-semibold" data-testid="proposal-reject">Reject</button>
        </div>
      ) : (
        <p className="mt-2 text-slate-mid">
          <span className={p.status === 'rejected' ? 'font-semibold' : 'font-semibold text-verde'}>{p.status[0].toUpperCase() + p.status.slice(1)}</span>
          {p.decidedBy ? ` by ${p.decidedBy}` : ''}{p.decidedAt ? ` on ${p.decidedAt.slice(0, 10)}` : ''}{p.decisionNote ? ` — "${p.decisionNote}"` : ''}
          {' '}<button onClick={() => onDecide(p, 'proposed')} className="ml-1 underline decoration-dotted">Undo</button>
        </p>
      )}
    </div>
  );
}

import { useMemo, useState } from 'react';
import type { Company } from '../types';
import { scoreCompany } from '../lib/scoring';
import { companyToHubSpot, dealToHubSpot, founderToHubSpot, isSyncableFounder, recommendationFor } from '../lib/crm';
import { api, ApiError } from '../lib/api';
import { useIntegrations } from '../store/integrations';
import { useCompanies } from '../store/companies';
import { ExceptionBadge, ScoreGauge } from './ui';
import { btnGhost, btnPrimary, ErrorNote, Field, Modal } from './Modal';
import { CompanyNotes } from './CompanyNotes';
import { confirmLeaveUnsavedNotes } from '../lib/unsavedNotes';
import { formatHq } from '../lib/companySource';
import {
  HUBSPOT_ACCELERATOR_OPTIONS,
  HUBSPOT_BUSINESS_MODEL_OPTIONS,
  HUBSPOT_DIVERSE_GROUP_OPTIONS,
  HUBSPOT_IMMIGRANT_BACKGROUND_OPTIONS,
  HUBSPOT_INDUSTRY_OPTIONS,
  HUBSPOT_RAISE_RANGE_OPTIONS,
  HUBSPOT_ROUND_OPTIONS,
  HUBSPOT_STATE_OPTIONS,
  isPassRevisitStage,
  normalizeDomain,
  PASS_REVISIT_NOTES_MAX,
  PASS_REVISIT_REASONS,
  RADAR_HUBSPOT_STAGE_GROUPS,
  type PassRevisitReason,
  type DuplicateMatch,
  type RadarHubSpotStage,
  type SyncResult,
} from '../../shared/integrations';

type Step = 'review' | 'duplicates' | 'done' | 'removed';

/**
 * Mandatory human-review modal in front of every HubSpot submission:
 * every field is editable, duplicates are surfaced before anything is
 * created, and nothing is written until the reviewer confirms.
 */
export function HubSpotModal({ c, onClose, onSynced, markApprovedOnSubmit = false }: {
  c: Company;
  onClose: () => void;
  onSynced?: () => void;
  /**
   * Opened from a company page: record "Approved for HubSpot" when the
   * reviewer actually submits — not when the popup opens. Opening it only
   * to read or write internal notes, then cancelling, changes nothing
   * (Andrew, 2026-11-18). Off for callers with no company row (Stealth Radar).
   */
  markApprovedOnSubmit?: boolean;
}) {
  const { status } = useIntegrations();
  const { enrichment: enrichmentMap, meta, refresh: refreshCompanies } = useCompanies();
  /**
   * Deal Radar never changes a record that is already in HubSpot (Andrew,
   * 2026-12-04) — including one it synced itself earlier. Changes to those
   * are made in HubSpot. The server refuses the same way.
   */
  const syncedHubSpotId = meta[c.id]?.hubspotCompanyId ?? null;
  const fit = useMemo(() => scoreCompany(c), [c]);

  const [company, setCompany] = useState(() => companyToHubSpot(c));
  const [notes, setNotes] = useState('');
  const [radarStage, setRadarStage] = useState<RadarHubSpotStage>('To Be Reviewed');
  // A list, like HubSpot's own Pass/Revisit Reasons (a multi-select).
  const [passReasons, setPassReasons] = useState<PassRevisitReason[]>([]);
  const [passNotes, setPassNotes] = useState('');
  const passStage = isPassRevisitStage(radarStage);
  const needsPassReason = passStage && passReasons.length === 0;
  const togglePassReason = (r: PassRevisitReason) =>
    setPassReasons((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]));
  /**
   * Contacts come from the ENRICHED founder when research verified one,
   * and otherwise from any imported founder row that is a real person.
   *
   * The imported `founders` table still carries "Unknown founder" for
   * most companies — syncing that would create a contact by that name in
   * a CRM the whole team shares. A probable candidate is excluded too:
   * it is a person we found and are not willing to assert, and writing
   * it to HubSpot asserts it permanently. See isSyncableFounder.
   */
  const enrichment = enrichmentMap[c.id];
  const [contacts, setContacts] = useState(() => {
    const verified = enrichment?.founder.value;
    if (verified) {
      // The email/LinkedIn on record live on the founder row of the same
      // name; without this the boxes opened empty for every researched
      // company even when a contact was saved.
      const key = (n: string) => n.toLowerCase().replace(/[^\p{L}\s]/gu, '').replace(/\s+/g, ' ').trim();
      const stored = c.founders.find((f) => key(f.name) === key(verified.name));
      return [founderToHubSpot(
        c,
        {
          name: verified.name,
          role: verified.title ?? '',
          background: enrichment.founder.summary,
          email: stored?.email,
          emailSource: stored?.emailSource,
          linkedin: stored?.linkedin,
        },
      )];
    }
    return c.founders.filter(isSyncableFounder).map((f) => founderToHubSpot(c, f));
  });

  const [step, setStep] = useState<Step>('review');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [matches, setMatches] = useState<DuplicateMatch[]>([]);
  const [result, setResult] = useState<SyncResult | null>(null);

  const hubspotNotConnected = status ? status.hubspot.mode !== 'live' : false;

  const setCompanyField = (k: keyof typeof company) => (v: string) =>
    setCompany((prev) => ({ ...prev, [k]: v || null }));

  /**
   * The internal-notes box lives in this popup now, so every way out of
   * the review step — Cancel, ✕, Escape, clicking outside, or moving on
   * to the duplicate check — asks first when a note is half-written
   * (same guard the company page uses; see src/lib/unsavedNotes.ts).
   */
  const close = () => { if (confirmLeaveUnsavedNotes()) onClose(); };

  async function runDuplicateCheck() {
    if (!confirmLeaveUnsavedNotes()) return;
    setBusy(true);
    setError(null);
    try {
      if (markApprovedOnSubmit) {
        // The approval decision is this click — recorded before the sync,
        // exactly as the old open-time status change did.
        await api.imports.setStatus(c.id, 'Approved for HubSpot', 'team');
        void refreshCompanies();
      }
      const { matches } = await api.hubspot.checkDuplicate({
        name: company.name,
        domain: company.domain,
        founderEmails: contacts.map((ct) => ct.email).filter((e): e is string => !!e),
      });
      setMatches(matches);
      if (matches.length === 0) {
        await submit('create-new', null);
      } else {
        setStep('duplicates');
      }
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  }

  /**
   * The company is already in HubSpot: send nothing, and delete it from
   * Deal Radar instead (Andrew, 2026-12-04). The delete also puts it on
   * the removed list, so automated sourcing won't bring it back. The
   * reason names the HubSpot record, so the audit log says why.
   */
  async function removeFromRadar() {
    const top = matches.find((m) => m.recordType === 'company') ?? matches[0];
    if (!top) return;
    setBusy(true);
    setError(null);
    try {
      const what = top.recordType === 'company' ? `company ${top.recordId} (${top.name})` : `founder contact ${top.recordId}`;
      await api.imports.removeCompany(c.id, `Already in HubSpot — ${what}, matched on ${top.matchedOn}. Nothing was sent to HubSpot.`.slice(0, 500));
      setStep('removed');
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  }

  /**
   * After a removal the company is gone, so the list is refreshed only
   * when the popup closes — refreshing earlier unmounts the company row
   * this popup lives in before the reviewer sees the confirmation.
   */
  const closeAfterRemoval = () => {
    onClose();
    void refreshCompanies();
    onSynced?.();
  };

  async function submit(resolution: 'create-new', existingRecordId: null) {
    setBusy(true);
    setError(null);
    try {
      // No "Approved by" picker (removed 2026-11-18, Andrew): the server
      // records the signed-in reviewer as the approver instead.
      const base = dealToHubSpot(c, null);
      const deal = {
        ...base,
        rationale: notes ? `${notes} — ${base.rationale}` : base.rationale,
        // Only for a Passed/Revisit stage; the server drops them otherwise too.
        passRevisitReasons: passStage && passReasons.length > 0 ? passReasons : null,
        passRevisitNotes: passStage && passNotes.trim() ? passNotes.trim() : null,
      };
      const res = await api.hubspot.syncCompany({
        company: { ...company, domain: normalizeDomain(company.website) },
        contacts,
        deal,
        radarStage,
        duplicateResolution: resolution,
        existingRecordId,
      });
      setResult(res);
      setStep('done');
      onSynced?.();
    } catch (e) {
      setError(e as ApiError);
      setStep('review');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={step === 'done' ? 'Added to HubSpot' : step === 'removed' ? 'Removed from Deal Radar' : `Review before adding ${c.name} to HubSpot`}
      eyebrow="HubSpot sync"
      onClose={step === 'removed' ? closeAfterRemoval : close}
      wide
    >
      {step === 'review' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <ScoreGauge score={fit.score} />
            <div>
              <div className="text-sm font-semibold">{recommendationFor(fit.score)}</div>
              <div className="text-xs text-slate-mid">VamosVentures Fit Score {fit.score.toFixed(1)} / 10 · {c.stage} · {formatHq(c.city, c.state)}</div>
            </div>
          </div>

          {hubspotNotConnected && (
            <ErrorNote
              message="This integration is not connected."
              hint="Add HubSpot credentials to the backend .env (see .env.example), then reload. Nothing can sync until then."
            />
          )}

          {syncedHubSpotId && (
            <div className="rounded-[2px] border border-marigold/50 bg-marigold-soft px-3 py-2 text-sm" data-testid="hubspot-already-synced">
              <div className="font-semibold">Already in HubSpot (company {syncedHubSpotId}).</div>
              <p className="mt-1 text-xs text-ink/80">
                Deal Radar doesn&apos;t update records that are already in HubSpot. Make any change, such as the deal stage, in HubSpot.
              </p>
            </div>
          )}

          {fit.exceptions.length > 0 && (
            <div className="space-y-1.5">
              {fit.exceptions.map((e) => (
                <div key={e.flag} className="rounded-[2px] border border-alerta/40 bg-alerta-soft px-3 py-2 text-xs">
                  <ExceptionBadge flag={e.flag} /> <span className="mt-1 block text-ink/80">{e.message}</span>
                </div>
              ))}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Company name" value={company.name} onChange={setCompanyField('name')} />
            <Field label="Website" value={company.website ?? ''} onChange={setCompanyField('website')} placeholder="https:// — leave empty if unknown" />
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Industry
              <select value={company.industry} onChange={(e) => setCompany((p) => ({ ...p, industry: e.target.value }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                {HUBSPOT_INDUSTRY_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Business model
              <select value={company.businessModel ?? ''} onChange={(e) => setCompany((p) => ({ ...p, businessModel: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_BUSINESS_MODEL_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <Field label="City" value={company.city} onChange={setCompanyField('city')} />
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              State
              <select value={company.state ?? ''} onChange={(e) => setCompany((p) => ({ ...p, state: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_STATE_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Round currently raising
              <select value={company.roundCurrentlyRaising ?? ''} onChange={(e) => setCompany((p) => ({ ...p, roundCurrentlyRaising: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_ROUND_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Total raising for round
              <select value={company.totalRaisingForRound ?? ''} onChange={(e) => setCompany((p) => ({ ...p, totalRaisingForRound: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_RAISE_RANGE_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Accelerator participation
              <select value={company.acceleratorParticipation ?? ''} onChange={(e) => setCompany((p) => ({ ...p, acceleratorParticipation: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_ACCELERATOR_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Diverse group
              <select value={company.diverseGroup ?? ''} onChange={(e) => setCompany((p) => ({ ...p, diverseGroup: e.target.value || null, diverseGroupOther: e.target.value === 'Other' ? p.diverseGroupOther : null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_DIVERSE_GROUP_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-mid">
              Immigrant background
              <select value={company.immigrantBackground ?? ''} onChange={(e) => setCompany((p) => ({ ...p, immigrantBackground: e.target.value || null }))} className="mt-0.5 w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs normal-case">
                <option value="">— not set —</option>
                {HUBSPOT_IMMIGRANT_BACKGROUND_OPTIONS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            {company.diverseGroup === 'Other' && (
              <Field label="Diverse group — specify" value={company.diverseGroupOther ?? ''} onChange={setCompanyField('diverseGroupOther')} />
            )}
          </div>
          <Field label="Company description" value={company.description} onChange={setCompanyField('description')} textarea />
          <Field label="Sourcing notes (added to the deal rationale)" value={notes} onChange={setNotes} textarea placeholder="Optional analyst notes" />

          <section>
            <h3 className="mb-1.5 font-mono text-[11px] uppercase tracking-widest text-slate-mid">Evidence going into the record ({c.evidence.length})</h3>
            <ul className="max-h-32 space-y-1 overflow-y-auto text-xs">
              {c.evidence.map((e) => (
                <li key={e.url} className="flex flex-wrap gap-1.5 text-slate-mid">
                  <span className="text-ink">{e.claim}</span>
                  <a href={e.url} target="_blank" rel="noreferrer" className="text-verde underline decoration-dotted">{e.source}</a>
                  <span className="font-mono text-[10px]">{e.date}</span>
                </li>
              ))}
            </ul>
          </section>

          <section>
            <h3 className="mb-1.5 font-mono text-[11px] uppercase tracking-widest text-slate-mid">Founder contacts ({contacts.length})</h3>
            {/*
              An empty contacts list is a deliberate outcome, not a bug,
              so it explains itself. The company and deal still sync —
              only the person is withheld, because a placeholder or an
              unconfirmed candidate written to HubSpot is asserted to the
              whole team permanently.
            */}
            {contacts.length === 0 && (
              <p className="mb-2 border border-line bg-paper px-3 py-2 text-xs leading-relaxed text-slate-mid">
                <span className="font-semibold text-ink">No founder contact will be created.</span>{' '}
                {enrichment
                  ? enrichment.founder.summary
                  : 'This company has not been through founder research yet.'}{' '}
                The company and deal still sync. Confirm a founder on the Stealth Founder Radar, or add the
                contact by hand in HubSpot, and re-sync to attach the person.
              </p>
            )}
            <div className="space-y-2">
              {contacts.map((ct, i) => (
                <div key={i} className="grid gap-2 rounded-[2px] border border-line bg-paper p-2.5 sm:grid-cols-3">
                  <Field label="Name" value={`${ct.firstName} ${ct.lastName}`.trim()} onChange={(v) => {
                    const [firstName, ...rest] = v.split(' ');
                    setContacts((prev) => prev.map((x, j) => j === i ? { ...x, firstName, lastName: rest.join(' ') } : x));
                  }} />
                  <Field label="Email (verified only)" value={ct.email ?? ''} onChange={(v) =>
                    setContacts((prev) => prev.map((x, j) => j === i ? { ...x, email: v || null } : x))
                  } placeholder="No verified email on record" />
                  <Field label="LinkedIn" value={ct.linkedinUrl ?? ''} onChange={(v) =>
                    setContacts((prev) => prev.map((x, j) => j === i ? { ...x, linkedinUrl: v || null } : x))
                  } placeholder="Public profile URL" />
                  <div className="sm:col-span-3 flex flex-wrap items-center gap-2 text-[11px] text-slate-mid">
                    <span className="font-mono uppercase">{ct.jobTitle}</span>
                    <span>· source: {ct.infoSource}</span>
                    <span>· {ct.verificationStatus}</span>
                    {/*
                      Nothing is rendered when no indicator is on record.
                      The previous caption ("Identity not on record —
                      never inferred") appeared on every contact and
                      restated a policy that is enforced in the data
                      layer, not by a label. See IdentityChips in ui.tsx.
                    */}
                    {ct.demographics.length > 0 && (
                      <span className="rounded-[2px] bg-verde-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-verde" title={ct.demographics.map((d) => `${d.indicator}: ${d.basis} — ${d.sourceName}`).join('\n')}>
                        {ct.demographics.map((d) => d.indicator).join(', ')} ✓ verified
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/*
            The reviewer's two action items — HubSpot stage and internal
            notes — sit together at the bottom, directly above the submit
            button, each in the same red "required" box so neither is
            skipped (Andrew 2026-11-19). Evidence moved above Founder
            contacts so nothing separates the two.
          */}
          <section className="rounded-[2px] border-2 border-alerta bg-paper p-3" data-testid="hubspot-modal-stage">
            <label className="block font-mono text-[11px] font-bold uppercase tracking-widest text-marigold">
              Choose the HubSpot stage <span className="text-alerta">* Required</span>
              <select value={radarStage} onChange={(e) => setRadarStage(e.target.value as RadarHubSpotStage)} className="mt-1.5 block w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs font-normal normal-case tracking-normal text-ink sm:w-1/2">
                {RADAR_HUBSPOT_STAGE_GROUPS.map((g) => (
                  <optgroup key={g.pipelineLabel} label={g.pipelineLabel}>
                    {g.stages.map((s) => <option key={s}>{s}</option>)}
                  </optgroup>
                ))}
              </select>
            </label>
            {/*
              HubSpot requires one or more pass/revisit reasons (its own
              multi-select) plus optional context whenever a deal moves into
              the Passed/Revisit Deals Pipeline; Deal Radar asks at the same
              moment, sends both to HubSpot's own properties, and keeps them
              to learn from (Andrew, 2026-11-19; multi-select 2026-12-01).
            */}
            {passStage && (
              <div className="mt-3 grid gap-3 border-t border-line pt-3" data-testid="hubspot-modal-pass-reason">
                <fieldset>
                  <legend className="font-mono text-[11px] font-bold uppercase tracking-widest text-marigold">
                    Pass/Revisit reasons <span className="text-alerta">* Required</span>
                    <span className="ml-2 font-body text-[11px] font-normal normal-case tracking-normal text-slate-mid">Choose all that apply</span>
                  </legend>
                  <div className={`mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 rounded-[2px] border bg-panel px-2 py-2 sm:grid-cols-3 ${passReasons.length > 0 ? 'border-line' : 'border-alerta'}`}>
                    {PASS_REVISIT_REASONS.map((r) => (
                      <label key={r.value} className="flex cursor-pointer items-center gap-1.5 font-body text-xs text-ink">
                        <input
                          type="checkbox"
                          checked={passReasons.includes(r.value)}
                          onChange={() => togglePassReason(r.value)}
                          className="accent-verde"
                        />
                        {r.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="block font-mono text-[11px] font-bold uppercase tracking-widest text-marigold">
                  Additional notes for pass/revisit reason
                  <textarea
                    value={passNotes}
                    onChange={(e) => setPassNotes(e.target.value)}
                    maxLength={PASS_REVISIT_NOTES_MAX}
                    rows={3}
                    placeholder="Added context — goes to HubSpot with the reason."
                    className="mt-1.5 block w-full rounded-[2px] border border-line bg-panel px-2 py-1.5 font-body text-xs font-normal normal-case tracking-normal text-ink"
                  />
                </label>
              </div>
            )}
          </section>

          {/*
            Internal notes live here, next to the "add to HubSpot" action,
            because the reviewer writes them as part of that decision
            (moved from the company page's section 09, Andrew 2026-11-18).
            They are Deal Radar's own notes: saved through the notes API,
            never part of the sync payload. The "Sourcing notes" field
            above is the one that DOES go to HubSpot.
          */}
          <section className="rounded-[2px] border-2 border-alerta bg-paper p-3" data-testid="hubspot-modal-internal-notes">
            <h3 className="mb-1 font-mono text-[11px] font-bold uppercase tracking-widest text-marigold">Internal notes <span className="text-alerta">* Required</span></h3>
            <CompanyNotes companyId={c.id} />
          </section>

          {error && <ErrorNote message={error.message} hint={error.hint} issues={error.issues} />}

          <footer className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <button className={btnGhost} onClick={close} data-testid="hubspot-modal-cancel">Cancel</button>
            {needsPassReason && (
              <span className="mr-auto text-[11px] text-alerta" data-testid="hubspot-modal-pass-reason-missing">Choose at least one pass/revisit reason first.</span>
            )}
            <button className={btnPrimary} onClick={runDuplicateCheck} disabled={busy || !company.name.trim() || hubspotNotConnected || needsPassReason || !!syncedHubSpotId}>
              {busy ? 'Checking for duplicates…' : 'Check duplicates & add to HubSpot'}
            </button>
          </footer>
        </div>
      )}

      {step === 'duplicates' && (
        <div className="space-y-3">
          <p className="text-sm">
            {matches.length} possible existing record{matches.length === 1 ? '' : 's'} found in HubSpot
            {matches[0]?.matchedOn === 'domain' ? ' with the same domain'
              : matches[0]?.matchedOn === 'founder-email' ? ' through a founder\'s email' : ' with a matching name'}.
            Nothing was sent to HubSpot. Deal Radar doesn&apos;t update records that are already there, so if this is the
            same company, remove it from Deal Radar. If the match is a different company, you can still create a new record.
          </p>
          <div className="space-y-2">
            {matches.map((m) => (
              <div key={m.recordId} className="flex flex-wrap items-center gap-2 rounded-[2px] border border-line bg-paper px-3 py-2 text-sm" data-testid="hubspot-duplicate-match">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{m.name}</div>
                  <div className="font-mono text-[11px] text-slate-mid">
                    {m.domain ?? 'no domain'} · matched on {m.matchedOn} · id {m.recordId}
                  </div>
                  {m.existingDeal && (
                    <div className="mt-1 text-xs text-ink/80" data-testid="hubspot-existing-deal">
                      Already has a deal: <span className="font-semibold">{m.existingDeal.name || 'Untitled deal'}</span> ({m.existingDeal.stage}).
                      {m.existingDeal.url && (
                        <>{' '}<a href={m.existingDeal.url} target="_blank" rel="noreferrer" className="text-verde underline">View deal</a></>
                      )}
                    </div>
                  )}
                  {m.recordType === 'contact' && (
                    <div className="mt-1 text-xs text-ink/80">
                      This founder is in HubSpot but not linked to any company.
                    </div>
                  )}
                </div>
                {m.url && <a href={m.url} target="_blank" rel="noreferrer" className="text-xs text-verde underline">View in HubSpot</a>}
              </div>
            ))}
          </div>
          {error && <ErrorNote message={error.message} hint={error.hint} issues={error.issues} />}
          <footer className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <button className={btnGhost} onClick={close} disabled={busy}>Cancel</button>
            <button className={btnGhost} onClick={() => setStep('review')} disabled={busy}>Back to review</button>
            <button className={btnGhost} onClick={() => submit('create-new', null)} disabled={busy} data-testid="hubspot-create-anyway">
              Different company — create a new record
            </button>
            <button className={btnPrimary} onClick={removeFromRadar} disabled={busy} data-testid="hubspot-remove-from-radar">
              {busy ? 'Working…' : 'Already in HubSpot — remove from Deal Radar'}
            </button>
          </footer>
        </div>
      )}

      {step === 'removed' && (
        <div className="space-y-3" data-testid="hubspot-removed">
          <div className="rounded-[2px] bg-verde-soft px-3 py-2 text-sm text-verde">
            <div className="font-semibold">{c.name} was removed from Deal Radar.</div>
            <p className="mt-1 text-xs text-ink/80">
              Nothing was sent to HubSpot, and automated sourcing won&apos;t add it back.
            </p>
          </div>
          <footer className="flex justify-end gap-2 border-t border-line pt-3">
            <button className={btnPrimary} onClick={closeAfterRemoval}>Done</button>
          </footer>
        </div>
      )}

      {step === 'done' && result && (
        <div className="space-y-3">
          <div className="rounded-[2px] bg-verde-soft px-3 py-2 text-sm text-verde">
            <div className="flex items-center gap-2 font-semibold">
              Saved — company {result.action}, {result.contactIds.length} contact{result.contactIds.length === 1 ? '' : 's'},
              {' '}{result.dealAction === 'linked-existing' ? 'linked to its existing deal' : `deal ${result.dealAction}`}
            </div>
            <p className="mt-1 text-xs text-ink/80">{result.message}</p>
          </div>
          <div className="font-mono text-[11px] text-slate-mid">
            Company id {result.companyId} · deal id {result.dealId}
          </div>
          {result.companyUrl && (
            <a href={result.companyUrl} target="_blank" rel="noreferrer" className="inline-block text-sm text-verde underline">
              Open company in HubSpot →
            </a>
          )}
          {result.dealUrl && (
            <a href={result.dealUrl} target="_blank" rel="noreferrer" className="ml-4 inline-block text-sm text-verde underline">
              Open deal in HubSpot →
            </a>
          )}
          <footer className="flex justify-end gap-2 border-t border-line pt-3">
            <button className={btnPrimary} onClick={onClose}>Done</button>
          </footer>
        </div>
      )}
    </Modal>
  );
}

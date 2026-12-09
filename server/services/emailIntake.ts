import { audit } from '../lib/guard';
import { aiConfigured } from '../env';
import { callBudgetedModel } from './aiClient';
import { normalizeEmail, normalizeLinkedInUrl } from '../../shared/founderContact';
import { queueAutoResearch } from './autoResearch';
import { fenceNonce, fenceUntrusted, parseModelJson, sanitizeUntrustedContent } from './aiGuard';
import {
  commitImportedCompany, importedCompanySchema, PLACEHOLDER_FOUNDED_YEAR, slug,
} from './imports';
import {
  createBatch, decideCandidate, getCandidate, insertCandidate, listCandidates, updateCandidateExtracted,
  type EmailIntakeCandidate,
} from '../db/repos/emailIntake';
import { classifyCompany, matchSubvertical } from '../enrichment/verticalClassifier';
import { officialSubcategory } from '../../src/data/taxonomy';
import { isClassified } from '../../shared/enrichment';
import { EMAIL_INTAKE_PROMPT } from '../../src/lib/emailIntakePrompt';
import { VERTICAL_ID_VALUES } from '../../src/types';
import { concernSummary, intakeOutsideUsLatAm, sanitizeClaudeConcerns, screenCandidate } from './intakeScreening';

/**
 * Second intake path for messy, unstructured inbound deal-flow email text.
 *
 * Extraction runs one of two ways, both producing the same JSON reply
 * (shape set by EMAIL_INTAKE_PROMPT, src/lib/emailIntakePrompt.ts):
 *  - "Extract with Claude": the server sends the pasted email through the
 *    budgeted, guarded model gateway (extractEmailWithAi below).
 *  - Copy-paste: a reviewer runs the same prompt in their own Claude.ai
 *    chat and pastes the reply back (submitEmailIntakeBatch).
 * Either way the reply is treated like any other untrusted input — parsed
 * defensively, never assumed well-formed — and NOTHING it contains becomes
 * a real, scored company until a human approves that specific candidate
 * (see `commitImportedCompany` in ./imports.ts, the one path onto the
 * companies table, shared with the CSV importer).
 *
 * Approval needs only what a forwarded email can realistically give plus
 * the two things that can't be backfilled later: the company's name, its
 * vertical (a human call that research never changes — see the
 * conflict-resolution rule in server/services/enrichment.ts), and who
 * forwarded it (the record's only evidence). Every other field the email
 * didn't state is written as an honest placeholder with `missing`
 * provenance, using the same conventions Deal Discovery uses, so the UI
 * shows "Missing", the score is marked provisional, and any later real
 * value overwrites it.
 */

const CANDIDATES_KEY = 'candidates';

export function parseExtractionReply(reply: string): { ok: true; candidates: unknown[] } | { ok: false; error: string } {
  const parsed = parseModelJson<{ candidates?: unknown }>(reply);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const candidates = parsed.value?.[CANDIDATES_KEY];
  if (!Array.isArray(candidates)) {
    return { ok: false, error: `Expected a JSON object with a "${CANDIDATES_KEY}" array — see the standard extraction prompt.` };
  }
  return { ok: true, candidates };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function isVerticalId(v: unknown): v is (typeof VERTICAL_ID_VALUES)[number] {
  return typeof v === 'string' && (VERTICAL_ID_VALUES as readonly string[]).includes(v);
}

/**
 * Claude proposes a vertical for every company it can (see the prompt);
 * that proposal pre-fills the dropdown and its `verticalReason` is shown
 * beside it, so the reviewer confirms or changes it before approving.
 *
 * When Claude gave none (or something that isn't one of the five ids),
 * fall back to suggesting one from whatever text IS on record, using the
 * SAME deterministic, no-model classifier the enrichment pipeline uses
 * (server/enrichment/verticalClassifier.ts). That fallback is attached as
 * `suggestedVertical`/`suggestedVerticalReason`, never written into
 * `vertical` itself. Extra keys on this object are dropped harmlessly by
 * `importedCompanySchema` at approve time.
 */
function resolveProposedVertical(raw: Record<string, unknown>): Record<string, unknown> {
  const proposed = typeof raw.vertical === 'string' ? raw.vertical.trim().toLowerCase() : '';
  if (isVerticalId(proposed)) {
    const reason = typeof raw.verticalReason === 'string' ? raw.verticalReason.trim() : '';
    return { vertical: proposed, ...(reason ? { verticalReason: reason } : {}) };
  }
  return { vertical: undefined, verticalReason: undefined, ...suggestVertical(raw) };
}

function suggestVertical(raw: Record<string, unknown>): Record<string, unknown> {
  const text = [raw.oneLiner, raw.subcategory, raw.quote]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('. ');
  if (!text.trim()) return {};
  const result = classifyCompany({ text, identityResolved: true, selfDescribed: false });
  if (!isClassified(result.primarySector)) return {};
  return { suggestedVertical: result.primarySector, suggestedVerticalReason: result.reason };
}

/**
 * Subcategories are never free text. Claude is told to pick an official
 * name from the vertical's own list; if it returns anything else, force-fit
 * from that vertical's taxonomy using the same matcher enrichment uses
 * (never reclassifying the vertical), and when nothing fits, leave it
 * unset so the reviewer picks one from the dropdown.
 */
function resolveSubcategory(raw: Record<string, unknown>, vertical: unknown): string | undefined {
  // Claude giving none is an honest "nothing fits" — never invent one here.
  if (!isVerticalId(vertical) || !present(raw.subcategory)) return undefined;
  const exact = officialSubcategory(vertical, raw.subcategory);
  if (exact) return exact;
  const text = [raw.subcategory, raw.oneLiner, raw.quote]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('. ');
  return officialSubcategory(vertical, text ? matchSubvertical(vertical, text) : null) ?? undefined;
}

/**
 * Where a candidate came from, when the app already knows it. An email
 * leaves "who forwarded this" for the reviewer; an uploaded file states
 * its own provenance (file name, row, who uploaded it, when), so the
 * reviewer never has to type it on every row.
 */
export interface KnownProvenance {
  fileName: string;
  submittedBy: string;
}

function rowsLabel(raw: Record<string, unknown>): string {
  const rows = Array.isArray(raw.sourceRows)
    ? raw.sourceRows.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (rows.length === 0) return '';
  return rows.length === 1 ? `row ${rows[0]}` : `rows ${rows.join(', ')}`;
}

/**
 * Founder identity a file states explicitly (Claude reports it with the
 * column/value it came from — see FILE_IMPORT_PROMPT), recorded with
 * basis 'Recorded in uploaded file' and a source naming the file, row,
 * uploader and that column/value. Only positive, explicit indicators are
 * kept; anything malformed is dropped rather than guessed at. Returns
 * undefined when nothing usable was stated.
 */
function fileIdentity(raw: unknown, provenance: KnownProvenance, rows: string): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (r.latinoLed === true) out.latinoLed = true;
  if (r.femaleLed === true) out.femaleLed = true;
  if (typeof r.otherUnderrepresented === 'string' && r.otherUnderrepresented.trim().length >= 2) {
    out.otherUnderrepresented = r.otherUnderrepresented.trim();
  }
  if (r.immigrantBackground === 'Immigrant' || r.immigrantBackground === 'First-generation immigrant') {
    out.immigrantBackground = r.immigrantBackground;
  }
  if (Object.keys(out).length === 0) return undefined;
  const statedIn = typeof r.statedIn === 'string' && r.statedIn.trim() ? r.statedIn.trim().slice(0, 200) : '';
  return {
    ...out,
    basis: 'Recorded in uploaded file',
    source: `${rows ? `${rows[0].toUpperCase()}${rows.slice(1)} of ` : ''}"${provenance.fileName}", uploaded by ${provenance.submittedBy} on ${today()}`
      + (statedIn ? ` (${statedIn})` : ''),
  };
}

/** Wrap one raw candidate object (as Claude reported it) into the shape the review queue and approve path expect. */
export function toQueuedCandidate(raw: Record<string, unknown>, provenance?: KnownProvenance): Record<string, unknown> {
  // Identity is accepted only from an uploaded file, as fileIdentity shapes
  // it — never from an email extraction or a pasted reply.
  const { quote, identity: rawIdentity, fitConcerns: rawConcerns, ...rest } = raw;
  // Claude's fit concerns are kept only when well-formed (a known kind and
  // a real excerpt as evidence) — see server/services/intakeScreening.ts.
  const fitConcerns = sanitizeClaudeConcerns(rawConcerns);
  const vertical = resolveProposedVertical(raw);
  const quoted = typeof quote === 'string' && quote.trim() ? quote.trim() : '';
  const rows = rowsLabel(raw);
  const evidence = provenance
    ? {
      type: 'Inbound referral',
      claim: quoted || `Listed in the uploaded file "${provenance.fileName}"${rows ? ` (${rows})` : ''}.`,
      source: `Uploaded file "${provenance.fileName}"`,
      url: `${rows ? `${rows[0].toUpperCase()}${rows.slice(1)} of ` : ''}"${provenance.fileName}", uploaded by ${provenance.submittedBy} on ${today()}`,
      date: today(),
    }
    : {
      type: 'Inbound referral',
      // Empty when Claude quoted nothing; completeForApproval fills a
      // plain description at approve time instead.
      claim: quoted,
      source: 'Forwarded email',
      // Left for the reviewer to fill in — only a human knows who
      // forwarded this and when. See the 'Inbound referral' evidence
      // type in src/types.ts: this field holds a description, not a link.
      url: '',
      date: today(),
    };
  const identity = provenance ? fileIdentity(rawIdentity, provenance, rows) : undefined;
  // A founder email/LinkedIn Claude reported is kept only if it is a
  // well-formed address / personal profile URL. A malformed one is dropped
  // here, at queue time, so it can never make the reviewer's Save fail.
  if (Array.isArray(rest.founders)) {
    rest.founders = (rest.founders as unknown[]).map((f) => {
      if (typeof f !== 'object' || f === null) return f;
      const { email: rawEmail, linkedin: rawLinkedin, ...founder } = f as Record<string, unknown>;
      const email = normalizeEmail(rawEmail);
      const linkedin = normalizeLinkedInUrl(rawLinkedin);
      return { ...founder, ...(email ? { email } : {}), ...(linkedin ? { linkedin } : {}) };
    });
  }
  return {
    ...rest,
    ...vertical,
    subcategory: resolveSubcategory(raw, vertical.vertical ?? vertical.suggestedVertical),
    evidence: [evidence],
    ...(identity ? { identity } : {}),
    ...(fitConcerns.length > 0 ? { fitConcerns } : {}),
  };
}

/** A raw reported entry the queue can act on: an object with a non-blank name. */
export function isNamedCandidate(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null
    && typeof (raw as Record<string, unknown>).name === 'string'
    && String((raw as Record<string, unknown>).name).trim().length > 0;
}

export interface EmailIntakeSubmitResult {
  batchId: string;
  candidates: EmailIntakeCandidate[];
  /** Raw entries with no usable name — nothing for a reviewer to act on, so these are dropped rather than queued. */
  skipped: number;
  /** Companies the email places outside the US and Latin America — dropped, never queued (Andrew, 2026-12-09). */
  outsideUsLatAm: { name: string; place: string }[];
}

export function submitEmailIntakeBatch(args: { reply: string; submittedBy: string }): EmailIntakeSubmitResult {
  const parsed = parseExtractionReply(args.reply);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error), { status: 422 });
  }

  const batchId = crypto.randomUUID();
  createBatch(batchId, args.submittedBy);

  const candidates: EmailIntakeCandidate[] = [];
  const outsideUsLatAm: { name: string; place: string }[] = [];
  let skipped = 0;
  for (const raw of parsed.candidates) {
    if (!isNamedCandidate(raw)) {
      skipped += 1;
      continue;
    }
    const queued = toQueuedCandidate(raw);
    const abroad = intakeOutsideUsLatAm(queued);
    if (abroad) {
      outsideUsLatAm.push({ name: String(queued.name), place: abroad.place });
      continue;
    }
    candidates.push(insertCandidate(batchId, queued));
  }

  audit({
    provider: 'system', mode: 'local', action: 'email-intake-submit', subject: batchId,
    outcome: 'ok',
    detail: `${candidates.length} candidate(s) queued for review by ${args.submittedBy}${skipped > 0 ? `; ${skipped} entr${skipped === 1 ? 'y' : 'ies'} dropped (no name)` : ''}`
      + `${outsideUsLatAm.length > 0 ? `; ${outsideUsLatAm.length} dropped as outside the US and Latin America (${outsideUsLatAm.map((o) => `${o.name}: ${o.place}`).join(', ')})` : ''}.`,
  });

  return { batchId, candidates, skipped, outsideUsLatAm };
}

// ── "Extract with Claude" ─────────────────────────────────────────

/**
 * Longest email accepted for one extraction (~15K tokens) — comfortably
 * inside the default 30K-token per-request input cap together with the
 * prompt. Longer emails are refused rather than silently cut, because a
 * truncated email would silently lose whichever companies were at the end.
 */
export const MAX_EMAIL_CHARS = 60_000;

/** Room for ~50 companies per email; priced at this worst case by the budget gate. */
const EXTRACTION_MAX_OUTPUT_TOKENS = 12_000;

/**
 * Send a pasted email to Claude through the budgeted gateway and queue
 * what it reports, exactly as if the reviewer had pasted Claude's reply
 * themselves. The email is untrusted: sanitized, fenced with an
 * unguessable delimiter, and any instruction-shaped text in it is flagged
 * to the model and recorded in the audit log — and the model's output can
 * only ever become pending queue rows a human must approve.
 */
export async function extractEmailWithAi(args: { email: string; submittedBy: string }): Promise<EmailIntakeSubmitResult> {
  if (!aiConfigured()) {
    throw Object.assign(
      new Error('No AI provider is configured, so Extract with Claude is unavailable. Use the Claude.ai copy-paste option instead.'),
      { status: 503 },
    );
  }
  const content = sanitizeUntrustedContent(args.email, { maxChars: MAX_EMAIL_CHARS });
  if (!content.text.trim()) {
    throw Object.assign(new Error('The pasted email is empty.'), { status: 422 });
  }
  if (content.truncated) {
    throw Object.assign(
      new Error(`This email is too long to extract in one go (over ${MAX_EMAIL_CHARS.toLocaleString()} characters). Split it into parts and extract each one.`),
      { status: 413 },
    );
  }

  const prompt = [
    EMAIL_INTAKE_PROMPT.trimEnd(),
    fenceUntrusted('email', content, fenceNonce()),
    'Respond with ONLY the JSON object described above.',
  ].join('\n');

  const { text } = await callBudgetedModel({
    prompt,
    feature: 'email-intake-extract',
    maxOutputTokens: EXTRACTION_MAX_OUTPUT_TOKENS,
    outputScalesWithInput: true,
    effort: 'low',
  });

  if (content.injectionFlags.length > 0) {
    audit({
      provider: 'ai', mode: 'live', action: 'email-intake-injection-flagged', subject: args.submittedBy,
      outcome: 'ok', detail: `Pasted email contained instruction-shaped text (${content.injectionFlags.join(', ')}); treated as data.`,
    });
  }

  try {
    return submitEmailIntakeBatch({ reply: text, submittedBy: args.submittedBy });
  } catch (e) {
    const err = e as Error & { status?: number };
    if (err.status === 422) {
      throw Object.assign(
        new Error(`Claude's reply couldn't be read as a list of companies (${err.message}). Try Extract again.`),
        { status: 502 },
      );
    }
    throw e;
  }
}

export function listEmailIntakeCandidates(): EmailIntakeCandidate[] {
  return listCandidates();
}

// ── Approval: name + vertical + forwarder; honest placeholders for the rest ──

function present(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function firstEvidence(extracted: Record<string, unknown>): Record<string, unknown> | undefined {
  return Array.isArray(extracted.evidence) ? (extracted.evidence as Record<string, unknown>[])[0] : undefined;
}

/**
 * The fields that block approval — the only ones a reviewer MUST supply.
 * `evidence` here means "who forwarded this, and when", the Inbound
 * referral evidence's description.
 */
export function approvalBlockers(extracted: Record<string, unknown>): string[] {
  const blockers: string[] = [];
  if (!present(extracted.name)) blockers.push('name');
  if (!isVerticalId(extracted.vertical)) blockers.push('vertical');
  if (!present(firstEvidence(extracted)?.url)) blockers.push('evidence');
  // Optional, but when given it must be one of the vertical's official names.
  if (present(extracted.subcategory) && !officialSubcategory(extracted.vertical as string, extracted.subcategory)) {
    blockers.push('subcategory');
  }
  return blockers;
}

/** A pending candidate's blocking-field list, for the review queue to show. */
export function candidateMissingFields(candidate: EmailIntakeCandidate): string[] {
  return approvalBlockers(candidate.extracted);
}

/**
 * Placeholders for everything an email may not state. Same wording and
 * values Deal Discovery uses (server/services/discovery.ts's
 * candidateToImportedCompany), so every intake path reads the same in the
 * UI and the scorer treats them identically: an "Unknown — not yet
 * researched" traction note is scored NOT ASSESSED, an "Unknown founder"
 * row is what founder resolution (setResolvedFounders) replaces, and the
 * founded-year sentinel is never displayed as a fact.
 */
const PLACEHOLDERS = {
  oneLiner: 'Unknown — pitch not yet verified',
  subcategory: 'Unclassified — requires manual review',
  stage: 'Unknown',
  city: 'Unknown',
  state: '??',
  foundedYear: PLACEHOLDER_FOUNDED_YEAR,
  teamSize: 1,
  traction: { level: 0, note: 'Unknown — not yet researched' },
  founders: [{ name: 'Unknown founder', role: 'Unknown', background: 'Unknown — requires manual research' }],
} as const;

/**
 * Placeholders placeholderFieldsFor (./imports.ts) can't recognize by
 * shape, so they're marked `missing` explicitly. The rest (subcategory,
 * stage, city, state, founded year) it already detects.
 */
const EXPLICIT_UNKNOWN: Partial<Record<keyof typeof PLACEHOLDERS, string[]>> = {
  oneLiner: ['oneLiner'],
  teamSize: ['teamSize'],
  traction: ['tractionLevel', 'tractionNote'],
};

const NO_QUOTE_CLAIM = 'Referred as a lead in a forwarded deal-flow email.';
const STAGE_VALUES = ['Pre-seed', 'Seed', 'Series A', 'Stealth', 'Unknown'];

/**
 * Turn a reviewed candidate into a full company record: keep everything
 * stated, normalize harmless formatting (state casing, a website with no
 * scheme, stage casing, a founder with no stated role/background), and
 * fill every unstated field with a placeholder. A value that IS present
 * but still invalid (e.g. state "Texas") is left as-is so the schema
 * rejects it and the reviewer fixes it — never silently replaced.
 */
function completeForApproval(id: string, extracted: Record<string, unknown>): {
  record: Record<string, unknown>;
  unknownFields: string[];
} {
  const record: Record<string, unknown> = { ...extracted, id };
  const unknownFields: string[] = [];

  for (const key of Object.keys(PLACEHOLDERS) as (keyof typeof PLACEHOLDERS)[]) {
    if (!present(record[key])) {
      record[key] = structuredClone(PLACEHOLDERS[key]);
      unknownFields.push(...(EXPLICIT_UNKNOWN[key] ?? []));
    }
  }

  const subcategory = officialSubcategory(record.vertical as string, record.subcategory);
  if (subcategory) record.subcategory = subcategory;
  if (typeof record.state === 'string' && record.state !== '??') record.state = record.state.trim().toUpperCase();
  if (typeof record.stage === 'string') {
    const match = STAGE_VALUES.find((s) => s.toLowerCase() === (record.stage as string).trim().toLowerCase());
    if (match) record.stage = match;
  }
  if (typeof record.website === 'string') {
    const w = record.website.trim();
    if (!w) delete record.website;
    else if (!/^https?:\/\//i.test(w)) record.website = `https://${w}`;
  }
  if (Array.isArray(record.founders)) {
    // Where a stated email came from: the uploaded file (with its row and
    // uploader), or the forwarded email (with who forwarded it, which the
    // reviewer fills in before approving).
    const statedIn = firstEvidence(record);
    const contactSource = statedIn
      ? `Stated in ${String(statedIn.source)}${typeof statedIn.url === 'string' && statedIn.url.trim() ? ` — ${statedIn.url.trim()}` : ''}`
      : 'Stated in the intake source';
    const named = (record.founders as Record<string, unknown>[])
      .filter((f) => typeof f?.name === 'string' && f.name.trim().length >= 2)
      .map((f) => {
        // A malformed address or a non-profile link is dropped, never
        // allowed to block the approval or reach HubSpot.
        const email = normalizeEmail(f.email);
        const linkedin = normalizeLinkedInUrl(f.linkedin);
        return {
          name: (f.name as string).trim(),
          role: typeof f.role === 'string' && f.role.trim() ? f.role.trim() : 'Unknown',
          background: typeof f.background === 'string' && f.background.trim().length >= 3
            ? f.background.trim() : 'Unknown — requires manual research',
          ...(email ? { email, emailSource: contactSource } : {}),
          ...(linkedin ? { linkedin } : {}),
        };
      });
    record.founders = named.length > 0 ? named : structuredClone(PLACEHOLDERS.founders);
  }
  // A file's identity indicators describe the team; the data model keeps
  // identity per founder, so it rides on the first founder (a placeholder
  // too — setResolvedFounders carries it over when research names people).
  if (record.identity && Array.isArray(record.founders) && record.founders.length > 0) {
    (record.founders as Record<string, unknown>[])[0] = { ...(record.founders as Record<string, unknown>[])[0], identity: record.identity };
  }
  delete record.identity;
  const evidence = firstEvidence(record);
  if (evidence) {
    record.evidence = [{
      ...evidence,
      claim: typeof evidence.claim === 'string' && evidence.claim.trim().length >= 3 ? evidence.claim.trim() : NO_QUOTE_CLAIM,
    }];
  }

  return { record, unknownFields };
}

export function updateEmailIntakeCandidate(
  id: number,
  patch: Record<string, unknown>,
): { ok: boolean; status?: number; error?: string } {
  const existing = getCandidate(id);
  if (!existing) return { ok: false, status: 404, error: `No email-intake candidate with id ${id}.` };
  const merged = { ...existing.extracted, ...patch };
  // The reviewer chose not to record the file's identity indicators.
  if (patch.identity === null) delete merged.identity;
  if (present(merged.subcategory) && !officialSubcategory(merged.vertical as string, merged.subcategory)) {
    if ('subcategory' in patch) {
      return { ok: false, status: 422, error: `"${String(patch.subcategory)}" is not an official subcategory of that vertical.` };
    }
    // The reviewer changed the vertical; the old subcategory belongs to the
    // previous vertical's taxonomy, so it no longer applies.
    delete merged.subcategory;
  }
  return updateCandidateExtracted(id, merged);
}

export function approveEmailIntakeCandidate(
  id: number,
  actor: string,
): { ok: true; companyId: string; possibleDuplicate: boolean } | { ok: false; status: number; error: string; missingFields?: string[] } {
  const existing = getCandidate(id);
  if (!existing) return { ok: false, status: 404, error: `No email-intake candidate with id ${id}.` };
  if (existing.status !== 'pending') return { ok: false, status: 409, error: `Candidate ${id} was already ${existing.status}.` };

  const blockers = approvalBlockers(existing.extracted);
  if (blockers.length > 0) {
    return {
      ok: false, status: 422,
      error: blockers.includes('subcategory')
        ? 'Pick a subcategory from the vertical\'s official list (or leave it blank) before approving.'
        : 'Fill in the company name, its vertical, and who forwarded it before approving.',
      missingFields: blockers,
    };
  }
  // Non-US (non-LatAm) companies never enter the Radar (Andrew, 2026-12-09).
  // They are dropped when the email/file is read; this catches a card a
  // reviewer edited to a non-US location, or one queued before the rule.
  const abroad = intakeOutsideUsLatAm(existing.extracted);
  if (abroad) {
    return {
      ok: false, status: 409,
      error: `Located in ${abroad.place}, outside the US and Latin America, so it can't be added to the Radar. Discard it, or correct the location if it's wrong.`,
    };
  }

  const { record, unknownFields } = completeForApproval(
    `imported-${slug(String(existing.extracted.name))}`,
    existing.extracted,
  );
  const parsed = importedCompanySchema.safeParse(record);
  if (!parsed.success) {
    // Only values that are PRESENT but invalid can land here — every
    // absent field was given a valid placeholder above.
    return {
      ok: false, status: 422,
      error: 'Some values need fixing before this can be approved.',
      missingFields: [...new Set(parsed.error.issues.map((i) => `${i.path.join('.') || 'record'}: ${i.message}`))],
    };
  }

  const { possibleDuplicate, companyId } = commitImportedCompany(parsed.data, {
    // A company from an uploaded file is a CSV import like any other:
    // tagged 'local-csv' so Settings' "Clear imported" can undo it.
    source: existing.source === 'file' ? 'local-csv' : 'email-intake',
    extraUnknownFields: unknownFields,
  });
  // Approving a flagged candidate is the reviewer overriding the fit
  // screen; the audit entry records which concerns they overrode.
  const screening = screenCandidate(existing.extracted);
  const decided = decideCandidate(id, 'promoted', actor, {
    promotedCompanyId: companyId,
    note: screening.flagged ? `Approved despite fit concerns: ${concernSummary(screening)}` : null,
  });
  if (!decided.ok) {
    // Lost a race with another reviewer between the checks above and here.
    return { ok: false, status: 409, error: decided.error ?? 'Could not record the decision.' };
  }
  audit({
    provider: 'system', mode: 'local', action: 'email-intake-approve', subject: companyId,
    outcome: 'ok', detail: `Candidate ${id} approved by ${actor}${possibleDuplicate ? ' (flagged as a possible duplicate)' : ''}${screening.flagged ? ` despite fit concerns (${concernSummary(screening)})` : ''}.`,
  });
  queueAutoResearch([companyId], actor);
  return { ok: true, companyId, possibleDuplicate };
}

export interface ApproveReadyResult {
  approved: number;
  possibleDuplicates: number;
  /** Pending candidates left in the queue: still missing a required field, or refused on approve. */
  notApproved: { id: number; name: string; reason: string }[];
  /** Ready candidates the fit screen flagged as a possible poor fit — left in the queue for the reviewer. */
  heldAsPoorFit: { id: number; name: string; reason: string }[];
}

/**
 * "Approve all ready": approve every pending candidate in one batch that
 * has nothing blocking it (name, vertical, provenance, and an official
 * subcategory if one is set). Each goes through exactly the same
 * approveEmailIntakeCandidate path as a single Approve click — same
 * checks, same dedupe, same audit entry, same background research — and
 * anything that isn't ready stays in the queue for the reviewer.
 */
export function approveReadyInBatch(batchId: string, actor: string): ApproveReadyResult {
  const result: ApproveReadyResult = { approved: 0, possibleDuplicates: 0, notApproved: [], heldAsPoorFit: [] };
  const pending = listCandidates('pending').filter((c) => c.batchId === batchId).reverse(); // file order
  for (const c of pending) {
    const name = String(c.extracted.name ?? '(unnamed)');
    const blockers = approvalBlockers(c.extracted);
    if (blockers.length > 0) {
      result.notApproved.push({ id: c.id, name, reason: `missing ${blockers.join(', ')}` });
      continue;
    }
    // Never bulk-approve a possible poor fit: the reviewer approves it
    // anyway, one at a time, or discards it.
    const screening = screenCandidate(c.extracted);
    if (screening.flagged) {
      result.heldAsPoorFit.push({ id: c.id, name, reason: concernSummary(screening) });
      continue;
    }
    const r = approveEmailIntakeCandidate(c.id, actor);
    if (r.ok) {
      result.approved += 1;
      if (r.possibleDuplicate) result.possibleDuplicates += 1;
    } else {
      result.notApproved.push({ id: c.id, name, reason: r.missingFields?.join('; ') || r.error });
    }
  }
  return result;
}

export function discardEmailIntakeCandidate(
  id: number,
  actor: string,
  note?: string | null,
): { ok: boolean; status?: number; error?: string } {
  const result = decideCandidate(id, 'discarded', actor, { note: note ?? null });
  if (!result.ok) {
    const notFound = /No email-intake candidate/.test(result.error ?? '');
    return { ok: false, status: notFound ? 404 : 409, error: result.error };
  }
  audit({
    provider: 'system', mode: 'local', action: 'email-intake-discard', subject: String(id),
    outcome: 'ok', detail: `Candidate ${id} discarded by ${actor}${note ? ` — ${note}` : ''}.`,
  });
  return { ok: true };
}

/**
 * "Discard all flagged": discard every pending candidate in one batch that
 * the fit screen flags as a possible poor fit, each through the same
 * discard path as a single click, with the concerns as the decision note
 * (kept on the candidate and in the audit log, so the team's poor-fit
 * calls stay reviewable).
 */
export function discardFlaggedInBatch(batchId: string, actor: string): { discarded: number; names: string[] } {
  const names: string[] = [];
  for (const c of listCandidates('pending').filter((x) => x.batchId === batchId)) {
    const screening = screenCandidate(c.extracted);
    if (!screening.flagged) continue;
    const r = discardEmailIntakeCandidate(c.id, actor, `Possible poor fit: ${concernSummary(screening)}`);
    if (r.ok) names.push(String(c.extracted.name ?? '(unnamed)'));
  }
  return { discarded: names.length, names };
}

import { excludedSectorIn } from '../../shared/excludedSectors';
import { outsideUsLatAm } from '../../shared/geography';
import { excludedBusinessIn, inactiveIn, matureStageIn } from '../sourcing/thesisFilter';

/**
 * Fit screen for the intake review queue (forwarded emails and uploaded
 * spreadsheets).
 *
 * Andrew submits whole emails and whole files, including companies that are
 * plainly not Vamos deals. Without this screen, every company Claude found
 * landed in the queue looking "Ready to approve", and "Approve all ready"
 * approved all of them. A poor fit only showed up after approval, as a low
 * Fit Score.
 *
 * Each pending candidate now carries a list of fit concerns from two places:
 *  - rules: the same deterministic, positive-evidence checks automatic
 *    sourcing uses to reject candidates (server/sourcing/thesisFilter.ts and
 *    shared/excludedSectors.ts): excluded sector, past target stage, outside
 *    the US and Latin America, services business, stated shutdown;
 *  - Claude: the extraction prompts ask for `fitConcerns` too, each with a
 *    verbatim excerpt as evidence. Claude catches what keyword rules miss,
 *    such as a company that fits none of the five verticals, an investor or
 *    an event listed in a newsletter, or a later-stage round described in
 *    words.
 *
 * Same rule as sourcing: a concern needs positive evidence. A gap in what
 * the email or file says ("stage not stated") is never a concern. A flagged
 * company is NOT deleted. It is held out of "Approve all ready", grouped
 * under "Possible poor fit" with its reasons, and the reviewer can discard
 * the flagged ones in one click or approve one anyway.
 *
 * Computed when the queue is read, never stored, so a reviewer's edit
 * (fixing a one-liner or a location) re-screens the card, and older pending
 * candidates are screened too. Only Claude's concerns are stored, on the
 * candidate's `fitConcerns`, because they cannot be recomputed.
 */

export const FIT_CONCERN_CODES = [
  'excluded-sector',
  'past-target-stage',
  'outside-geography',
  'services-business',
  'inactive',
  'no-matching-vertical',
  'not-a-startup',
] as const;
export type FitConcernCode = (typeof FIT_CONCERN_CODES)[number];

export const FIT_CONCERN_LABELS: Record<FitConcernCode, string> = {
  'excluded-sector': 'Excluded sector',
  'past-target-stage': 'Past pre-seed–Series A',
  'outside-geography': 'Outside US / Latin America',
  'services-business': 'Services business',
  inactive: 'No longer operating',
  'no-matching-vertical': 'Fits none of the five verticals',
  'not-a-startup': 'Not an investable startup',
};

export interface FitConcern {
  code: FitConcernCode;
  label: string;
  /** The words in the email/file (or the candidate's fields) that triggered it. */
  evidence: string;
  reason: string;
  by: 'rules' | 'claude';
}

export interface FitScreening {
  flagged: boolean;
  concerns: FitConcern[];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function isConcernCode(v: unknown): v is FitConcernCode {
  return typeof v === 'string' && (FIT_CONCERN_CODES as readonly string[]).includes(v);
}

/**
 * Keep only the well-formed concerns Claude reported: a known code and a
 * real excerpt as evidence. A concern with no evidence is dropped, never
 * guessed at. Applied once, when the candidate is queued.
 */
export function sanitizeClaudeConcerns(raw: unknown): { concern: FitConcernCode; evidence: string; reason?: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { concern: FitConcernCode; evidence: string; reason?: string }[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const code = str(r.concern).toLowerCase();
    const evidence = str(r.evidence).slice(0, 300);
    if (!isConcernCode(code) || evidence.length < 3) continue;
    if (out.some((c) => c.concern === code)) continue;
    const reason = str(r.reason).slice(0, 300);
    out.push({ concern: code, evidence, ...(reason ? { reason } : {}) });
  }
  return out;
}

/** The deterministic checks: the sourcing thesis gate, applied to what the email/file stated. */
function ruleConcerns(extracted: Record<string, unknown>): FitConcern[] {
  const out: FitConcern[] = [];
  const name = str(extracted.name);
  const oneLiner = str(extracted.oneLiner);
  const firstEvidence = Array.isArray(extracted.evidence) ? (extracted.evidence[0] as Record<string, unknown> | undefined) : undefined;
  // The excerpt Claude quoted from the email/file as the reason to look at
  // this company. (On a queued candidate it lives on the evidence claim.)
  // A file row with nothing to quote gets a stock "Listed in the uploaded
  // file …" claim, whose file name must not be read as the company's words.
  const claim = str(firstEvidence?.claim);
  const quote = (claim.startsWith('Listed in the uploaded file') ? '' : claim) || str(extracted.quote);
  // What the company says it IS: name and one-liner only, like sourcing.
  const ownDescription = [name, oneLiner].filter(Boolean).join(' \n ');
  // Everything stated about it, for stage, services and shutdown wording.
  const stated = [oneLiner, str(extracted.raising), quote].filter(Boolean).join(' \n ');

  const sector = excludedSectorIn(ownDescription);
  if (sector) {
    out.push({
      code: 'excluded-sector', label: FIT_CONCERN_LABELS['excluded-sector'], by: 'rules', evidence: sector.evidence,
      reason: `${sector.sector} is a sector Vamos does not invest in.`,
    });
  }
  const mature = matureStageIn(stated);
  if (mature) {
    out.push({
      code: 'past-target-stage', label: FIT_CONCERN_LABELS['past-target-stage'], by: 'rules', evidence: mature.evidence,
      reason: `States ${mature.label}, past the pre-seed to Series A range Vamos invests in.`,
    });
  }
  const location = intakeOutsideUsLatAm(extracted);
  if (location) {
    out.push({
      code: 'outside-geography', label: FIT_CONCERN_LABELS['outside-geography'], by: 'rules',
      evidence: [str(extracted.city), str(extracted.state)].filter(Boolean).join(', '),
      reason: `Located in ${location.place}, outside the US and Latin America.`,
    });
  }
  const services = excludedBusinessIn(stated);
  if (services) {
    out.push({
      code: 'services-business', label: FIT_CONCERN_LABELS['services-business'], by: 'rules', evidence: services.evidence,
      reason: `Describes a ${services.label}: revenue scales with headcount, outside the product-led thesis.`,
    });
  }
  const dead = inactiveIn(stated);
  if (dead) {
    out.push({
      code: 'inactive', label: FIT_CONCERN_LABELS.inactive, by: 'rules', evidence: dead.evidence,
      reason: `States the company is no longer operating (${dead.label}).`,
    });
  }
  return out;
}

/**
 * Where an intake candidate (email or spreadsheet) is known to be, when
 * that is outside the US and Latin America — or null. Unlike the other
 * concerns this one BLOCKS (Andrew, 2026-12-09): such a company is dropped
 * when the email or file is read, never queued, and refused on approve if
 * a reviewer's edit gives a queued card a non-US location. Only the
 * location the email/file STATES counts (the rules check, not Claude's
 * own outside-geography concern, which may be about a market rather than
 * an office). An unstated location never blocks.
 */
export function intakeOutsideUsLatAm(extracted: Record<string, unknown>): { place: string } | null {
  const firstEvidence = Array.isArray(extracted.evidence) ? (extracted.evidence[0] as Record<string, unknown> | undefined) : undefined;
  const claim = str(firstEvidence?.claim);
  const quote = (claim.startsWith('Listed in the uploaded file') ? '' : claim) || str(extracted.quote);
  const loc = outsideUsLatAm(str(extracted.city), str(extracted.state), [str(extracted.name), str(extracted.oneLiner), quote].join(' \n '));
  return loc ? { place: loc.place } : null;
}

/** Rule concerns first, then any Claude concern of a kind the rules didn't already find. */
export function screenCandidate(extracted: Record<string, unknown>): FitScreening {
  const concerns = ruleConcerns(extracted);
  for (const c of sanitizeClaudeConcerns(extracted.fitConcerns)) {
    if (concerns.some((x) => x.code === c.concern)) continue;
    concerns.push({
      code: c.concern, label: FIT_CONCERN_LABELS[c.concern], by: 'claude', evidence: c.evidence,
      reason: c.reason ?? FIT_CONCERN_LABELS[c.concern],
    });
  }
  return { flagged: concerns.length > 0, concerns };
}

/** "Excluded sector; Past pre-seed–Series A" — for audit entries and discard notes. */
export function concernSummary(screening: FitScreening): string {
  return screening.concerns.map((c) => c.label).join('; ');
}

import { z } from 'zod';

/**
 * The review digest — step 2 of "learn from reviews" (Andrew, 2026-12-01).
 *
 * Once a month (and on demand from Settings) Claude reads the team's
 * recent decisions — Deal Radar internal notes and stage decisions, plus
 * HubSpot deal decisions with their pass/revisit reasons and notes — and
 * PROPOSES changes to the Radar's levers. A person approves or rejects
 * each proposal; approved ones are implemented by hand, with tests and a
 * backtest, like any other change. The digest never changes scoring or
 * sourcing by itself.
 */

/** The four levers the Radar can be tuned with, plus the sector rule and a catch-all. */
export const DIGEST_LEVERS = ['search-terms', 'sources', 'thesis-filter', 'excluded-sectors', 'score-weights', 'other'] as const;
export type DigestLever = (typeof DIGEST_LEVERS)[number];

export const DIGEST_LEVER_LABELS: Record<DigestLever, string> = {
  'search-terms': 'Search terms',
  sources: 'Sources',
  'thesis-filter': 'Thesis filter',
  'excluded-sectors': 'Excluded sectors',
  'score-weights': 'Fit Score weights',
  other: 'Other',
};

export const PROPOSAL_STATUSES = ['proposed', 'approved', 'rejected', 'implemented'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** What Claude must reply with. Parsed strictly; anything else fails the run. */
export const digestProposalSchema = z.object({
  lever: z.enum(DIGEST_LEVERS),
  title: z.string().trim().min(3).max(200),
  change: z.string().trim().min(3).max(1200),
  rationale: z.string().trim().min(3).max(2000),
  evidence: z.array(z.string().trim().max(500)).max(8).default([]),
  supportingDecisions: z.number().int().min(0).max(10_000).default(0),
  confidence: z.enum(['low', 'medium', 'high']),
});
export type DigestProposalReply = z.infer<typeof digestProposalSchema>;

export const digestReplySchema = z.object({
  summary: z.string().trim().min(3).max(4000),
  themes: z.array(z.object({
    theme: z.string().trim().min(1).max(200),
    count: z.number().int().min(0).max(10_000),
    detail: z.string().trim().max(1000).default(''),
  })).max(10).default([]),
  proposals: z.array(digestProposalSchema).max(8).default([]),
  /** Where the data was too thin or inconsistent to conclude anything. */
  dataNotes: z.string().trim().max(1500).default(''),
});
export type DigestReply = z.infer<typeof digestReplySchema>;

export interface DigestCounts {
  radarNotes: number;
  radarDecisions: number;
  hubspotDecisions: number;
  /** Items left out to keep the request inside the input cap. */
  omitted: number;
  /** Why HubSpot was not read, when it was not (not connected, no stage mapping). */
  hubspotSkipped: string | null;
}

export interface DigestProposal extends DigestProposalReply {
  id: number;
  digestId: string;
  status: ProposalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface ReviewDigest {
  id: string;
  createdAt: string;
  periodFrom: string;
  periodTo: string;
  trigger: 'scheduled' | 'manual';
  triggeredBy: string | null;
  status: 'ok' | 'skipped' | 'error';
  counts: DigestCounts;
  summary: string | null;
  themes: DigestReply['themes'];
  dataNotes: string | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
  proposals: DigestProposal[];
}

export interface DigestPreview {
  periodFrom: string;
  periodTo: string;
  counts: DigestCounts;
  model: string;
  estimatedInputTokens: number;
  /** Worst case: full input plus the full output allowance. Real runs cost less. */
  maxCostUsd: number;
  aiAvailable: boolean;
  aiUnavailableReason: string | null;
}

export const proposalDecisionSchema = z.object({
  status: z.enum(['approved', 'rejected', 'implemented', 'proposed']),
  note: z.string().trim().max(1000).optional(),
});

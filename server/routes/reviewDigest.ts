import { Router } from 'express';
import { z } from 'zod';
import { wrap } from './helpers';
import { requireAdmin } from '../lib/auth';
import { resolveReviewer } from '../lib/reviewer';
import { audit } from '../lib/guard';
import { approvedProposals, decideProposal, listDigests } from '../db/repos/reviewDigests';
import { previewDigest, runDigest, SCHEDULED_DIGEST_HOUR_CENTRAL } from '../services/reviewDigest';
import { schedulerEnabled } from '../env';
import { proposalDecisionSchema } from '../../shared/reviewDigest';

/**
 * The review digest (Settings → "Learning from reviews"). Admin only.
 * Preview reads Deal Radar and HubSpot and makes no model call; run
 * makes exactly one, through the budgeted AI gateway.
 */
export const reviewDigestRouter = Router();

reviewDigestRouter.get('/review-digest', requireAdmin, wrap(async (_req, res) => {
  res.json({
    digests: listDigests(12),
    approved: approvedProposals(),
    schedule: {
      active: schedulerEnabled(),
      label: schedulerEnabled()
        ? `Runs automatically on the 1st of each month from ${SCHEDULED_DIGEST_HOUR_CENTRAL}:00 AM Central.`
        : 'Automatic monthly runs are off on this server (RUN_SCHEDULER=false). Use "Run digest now".',
    },
  });
}));

reviewDigestRouter.post('/review-digest/preview', requireAdmin, wrap(async (_req, res) => {
  res.json(await previewDigest());
}));

reviewDigestRouter.post('/review-digest/run', requireAdmin, wrap(async (req, res) => {
  const reviewer = resolveReviewer(req);
  res.json({ digest: await runDigest({ trigger: 'manual', actor: reviewer?.label ?? 'admin' }) });
}));

reviewDigestRouter.post('/review-digest/proposals/:id/decision', requireAdmin, wrap(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const body = proposalDecisionSchema.parse(req.body);
  const reviewer = resolveReviewer(req);
  const who = reviewer?.label ?? 'admin';
  const updated = decideProposal(id, body.status, who, body.note?.trim() || null);
  if (!updated) {
    res.status(404).json({ error: 'not-found', message: 'That proposal does not exist.' });
    return;
  }
  audit({ provider: 'system', mode: 'local', action: 'review-digest-decision', subject: String(id), outcome: 'ok', detail: `${body.status} by ${who}: ${updated.title}` });
  res.json({ proposal: updated });
}));

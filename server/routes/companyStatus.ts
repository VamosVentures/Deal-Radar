import { Router } from 'express';
import { wrap } from './helpers';
import { requireAdmin } from '../lib/auth';
import { resolveReviewer } from '../lib/reviewer';
import {
  excludedByStatusCheck, keepCompany, lastStatusCheck, runStatusCheck, statusCheckRunning, WEBSITE_DEAD_AFTER_DAYS,
} from '../services/companyStatusCheck';
import { audit } from '../lib/guard';
import { excludedByGeography, keepCompanyDespiteGeography, keptByGeography } from '../services/geographyGate';

/** Settings → Acquired & inactive companies. Admin only. See server/services/companyStatusCheck.ts. */
export const companyStatusRouter = Router();

companyStatusRouter.get('/admin/company-status-check', requireAdmin, wrap(async (_req, res) => {
  res.json({ last: lastStatusCheck(), running: statusCheckRunning(), excluded: excludedByStatusCheck(), websiteDeadAfterDays: WEBSITE_DEAD_AFTER_DAYS });
}));

/** Starts a full check in the background — it takes minutes — and returns at once. */
companyStatusRouter.post('/admin/company-status-check', requireAdmin, wrap(async (req, res) => {
  if (statusCheckRunning()) {
    res.status(409).json({ error: 'conflict', message: 'A company status check is already running.' });
    return;
  }
  const actor = resolveReviewer(req)?.label ?? 'admin';
  void runStatusCheck(actor).catch((e) => {
    audit({ provider: 'system', mode: 'local', action: 'company-status-check', subject: actor, outcome: 'error', detail: (e as Error).message.slice(0, 300) });
  });
  res.status(202).json({ started: true });
}));

companyStatusRouter.post('/admin/company-status-check/keep/:id', requireAdmin, wrap(async (req, res) => {
  const ok = keepCompany(req.params.id as string, resolveReviewer(req)?.label ?? 'admin');
  if (!ok) {
    res.status(404).json({ error: 'not-found', message: 'That company does not exist.' });
    return;
  }
  res.json({ ok: true });
}));

// ── Settings → Outside US / LatAm companies (services/geographyGate.ts) ──

companyStatusRouter.get('/admin/geography-gate', requireAdmin, wrap(async (_req, res) => {
  res.json({ excluded: excludedByGeography(), kept: keptByGeography() });
}));

companyStatusRouter.post('/admin/geography-gate/keep/:id', requireAdmin, wrap(async (req, res) => {
  const ok = keepCompanyDespiteGeography(req.params.id as string, resolveReviewer(req)?.label ?? 'admin');
  if (!ok) {
    res.status(404).json({ error: 'not-found', message: 'That company does not exist.' });
    return;
  }
  res.json({ ok: true });
}));

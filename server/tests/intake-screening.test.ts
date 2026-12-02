import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { resetDbForTests } from '../db/client';
import { listCompanies } from '../db/repos/companies';
import { getCandidate } from '../db/repos/emailIntake';
import {
  approveEmailIntakeCandidate, approveReadyInBatch, discardFlaggedInBatch, listEmailIntakeCandidates,
  submitEmailIntakeBatch, toQueuedCandidate, updateEmailIntakeCandidate,
} from '../services/emailIntake';
import { sanitizeClaudeConcerns, screenCandidate } from '../services/intakeScreening';
import { EMAIL_INTAKE_PROMPT } from '../../src/lib/emailIntakePrompt';
import { FILE_IMPORT_PROMPT } from '../services/fileImportPrompt';

const FIT = {
  name: 'Acme Health', oneLiner: 'Remote patient monitoring for cardiac care.',
  vertical: 'health', stage: 'Seed', city: 'Austin', state: 'TX',
  quote: 'Piloting with 2 regional hospital systems.',
};

function queued(raw: Record<string, unknown>) {
  return toQueuedCandidate(raw);
}

describe('intake fit screening', () => {
  beforeEach(() => {
    store.resetForTests();
    resetDbForTests();
  });

  describe('rules (the sourcing thesis gate, applied to what the email/file stated)', () => {
    it('passes a company with no evidence of a poor fit', () => {
      expect(screenCandidate(queued(FIT))).toEqual({ flagged: false, concerns: [] });
    });

    it('never flags a company for what the email does NOT say', () => {
      const s = screenCandidate(queued({ name: 'Mystery Co', vertical: 'fintech' }));
      expect(s.flagged).toBe(false);
    });

    it('flags an excluded sector from the company\'s own description', () => {
      const s = screenCandidate(queued({ ...FIT, name: 'Nestly', oneLiner: 'A proptech platform for landlords and tenants.' }));
      expect(s.flagged).toBe(true);
      expect(s.concerns[0]).toMatchObject({ code: 'excluded-sector', by: 'rules' });
      expect(s.concerns[0].reason).toContain('PropTech');
    });

    it('does not flag a company that sells TO an excluded sector (CPG/Media exemption)', () => {
      const s = screenCandidate(queued({ ...FIT, name: 'Carbonwise', oneLiner: 'Carbon accounting for CPG brands.' }));
      expect(s.concerns.map((c) => c.code)).not.toContain('excluded-sector');
    });

    it('flags a stated later-stage round in the raising text or the quote', () => {
      expect(screenCandidate(queued({ ...FIT, raising: 'Raising a $40M Series B' })).concerns[0])
        .toMatchObject({ code: 'past-target-stage', evidence: 'Series B' });
      expect(screenCandidate(queued({ ...FIT, quote: 'The company was acquired by Oracle last year.' })).flagged).toBe(true);
    });

    it('flags a non-US company unless it is focused on Latin America', () => {
      expect(screenCandidate(queued({ ...FIT, city: 'London, United Kingdom', state: undefined })).concerns[0])
        .toMatchObject({ code: 'outside-geography' });
      expect(screenCandidate(queued({ ...FIT, city: 'Madrid, Spain', state: undefined, oneLiner: 'Payroll for SMBs across Latin America.' })).flagged)
        .toBe(false);
      expect(screenCandidate(queued({ ...FIT, city: 'São Paulo, Brazil', state: undefined })).flagged).toBe(false);
    });

    it('flags a self-described services business and a stated shutdown', () => {
      expect(screenCandidate(queued({ ...FIT, oneLiner: 'A digital agency building apps for hospitals.' })).concerns[0].code)
        .toBe('services-business');
      expect(screenCandidate(queued({ ...FIT, quote: 'The startup shut down in March.' })).concerns[0].code).toBe('inactive');
    });

    it('ignores the stock "Listed in the uploaded file" claim, so a file name is never read as evidence', () => {
      const raw = { name: 'Plain Row Co', vertical: 'fintech', sourceRows: [3] };
      const c = toQueuedCandidate(raw, { fileName: 'Series B and IPO list.xlsx', submittedBy: 'Andrew' });
      expect(screenCandidate(c).flagged).toBe(false);
    });

    it('re-screens after a reviewer edit (concerns are computed, never stored)', () => {
      const r = submitEmailIntakeBatch({
        reply: JSON.stringify({ candidates: [{ ...FIT, oneLiner: 'An edtech platform for K-12 schools.' }] }),
        submittedBy: 'Andrew',
      });
      const id = r.candidates[0].id;
      expect(screenCandidate(getCandidate(id)!.extracted).flagged).toBe(true);
      updateEmailIntakeCandidate(id, { oneLiner: 'Workforce training for hospital staff.' });
      expect(screenCandidate(getCandidate(id)!.extracted).flagged).toBe(false);
    });
  });

  describe('Claude\'s concerns', () => {
    it('keeps only well-formed concerns: a known code and a real excerpt', () => {
      expect(sanitizeClaudeConcerns([
        { concern: 'not-a-startup', evidence: 'Sequoia led the round', reason: 'An investor, not a company.' },
        { concern: 'made-up-code', evidence: 'something' },
        { concern: 'no-matching-vertical', evidence: '' },
        { concern: 'not-a-startup', evidence: 'duplicate of the first' },
        'junk',
      ])).toEqual([{ concern: 'not-a-startup', evidence: 'Sequoia led the round', reason: 'An investor, not a company.' }]);
      expect(sanitizeClaudeConcerns(undefined)).toEqual([]);
    });

    it('stores Claude\'s concerns on the queued candidate and shows them in the screen', () => {
      const c = queued({ ...FIT, fitConcerns: [{ concern: 'no-matching-vertical', evidence: 'a luxury watch brand', reason: 'Fits none of the verticals.' }] });
      expect(c.fitConcerns).toHaveLength(1);
      const s = screenCandidate(c);
      expect(s.flagged).toBe(true);
      expect(s.concerns[0]).toMatchObject({ code: 'no-matching-vertical', by: 'claude', evidence: 'a luxury watch brand' });
    });

    it('a rule and Claude finding the same kind of concern show once (the rule\'s)', () => {
      const c = queued({ ...FIT, raising: 'Series C', fitConcerns: [{ concern: 'past-target-stage', evidence: 'Series C' }] });
      const s = screenCandidate(c);
      expect(s.concerns).toHaveLength(1);
      expect(s.concerns[0].by).toBe('rules');
    });
  });

  describe('the review queue', () => {
    function submitMixed() {
      return submitEmailIntakeBatch({
        reply: JSON.stringify({
          candidates: [
            FIT,
            { ...FIT, name: 'Nestly', oneLiner: 'A proptech platform for landlords and tenants.' },
            { ...FIT, name: 'Big Fund Capital', fitConcerns: [{ concern: 'not-a-startup', evidence: 'Big Fund Capital led the round' }] },
          ],
        }),
        submittedBy: 'Andrew',
      });
    }
    function fillForwarder() {
      for (const c of listEmailIntakeCandidates().filter((x) => x.status === 'pending')) {
        const ev = (c.extracted.evidence as Record<string, unknown>[])[0];
        updateEmailIntakeCandidate(c.id, { evidence: [{ ...ev, url: 'Forwarded by Andrew, 2026-12-02' }] } as Record<string, unknown>);
      }
    }

    it('"Approve all ready" approves the fits and holds back every possible poor fit', () => {
      const { batchId } = submitMixed();
      fillForwarder();
      const before = listCompanies().length;
      const r = approveReadyInBatch(batchId, 'Andrew');
      expect(r.approved).toBe(1);
      expect(r.heldAsPoorFit.map((h) => h.name).sort()).toEqual(['Big Fund Capital', 'Nestly']);
      expect(r.heldAsPoorFit.find((h) => h.name === 'Nestly')?.reason).toBe('Excluded sector');
      expect(listCompanies().length).toBe(before + 1);
      expect(listEmailIntakeCandidates().filter((c) => c.status === 'pending')).toHaveLength(2);
    });

    it('"Discard all flagged" discards only the flagged ones, with the concerns as the note', () => {
      const { batchId } = submitMixed();
      const r = discardFlaggedInBatch(batchId, 'Andrew');
      expect(r.discarded).toBe(2);
      const all = listEmailIntakeCandidates();
      expect(all.filter((c) => c.status === 'pending').map((c) => c.extracted.name)).toEqual(['Acme Health']);
      const nestly = all.find((c) => c.extracted.name === 'Nestly')!;
      expect(nestly.status).toBe('discarded');
      expect(nestly.decisionNote).toBe('Possible poor fit: Excluded sector');
    });

    it('a reviewer can still approve a flagged company one at a time, and the override is recorded', () => {
      submitMixed();
      fillForwarder();
      const nestly = listEmailIntakeCandidates().find((c) => c.extracted.name === 'Nestly')!;
      const r = approveEmailIntakeCandidate(nestly.id, 'Andrew');
      expect(r.ok).toBe(true);
      expect(getCandidate(nestly.id)!.decisionNote).toBe('Approved despite fit concerns: Excluded sector');
    });
  });

  it('both extraction prompts ask for fitConcerns with the same codes the server accepts', () => {
    for (const prompt of [EMAIL_INTAKE_PROMPT, FILE_IMPORT_PROMPT]) {
      expect(prompt).toContain('"fitConcerns"');
      for (const code of ['excluded-sector', 'past-target-stage', 'outside-geography', 'services-business', 'inactive', 'no-matching-vertical', 'not-a-startup']) {
        expect(prompt).toContain(code);
        expect(sanitizeClaudeConcerns([{ concern: code, evidence: 'some excerpt' }])).toHaveLength(1);
      }
      expect(prompt).toContain('Never raise a concern because something is NOT stated');
    }
  });
});

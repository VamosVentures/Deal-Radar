import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '../lib/store';
import { resetDbForTests } from '../db/client';

/**
 * The monthly review digest (step 2 of "learn from reviews", 2026-12-01).
 * The AI provider is stubbed through fetch — no request leaves the
 * process — and HubSpot is the in-memory MockHubSpot.
 */
vi.mock('../env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env')>();
  const fake = { AI_PROVIDER: 'anthropic', AI_MODEL: 'claude-sonnet-5-5' } as Record<string, string>;
  return {
    ...actual,
    env: new Proxy(actual.env, { get: (t, k) => (k in fake ? fake[k as string] : t[k as keyof typeof t]) }),
    aiConfigured: () => true,
    aiKey: () => 'test-key-not-real',
  };
});

const { saveCompany } = await import('../db/repos/companies');
const { setConfig } = await import('../db/repos/operations');
const { createNote } = await import('../db/repos/notes');
const { recordStageDecision } = await import('../db/repos/stageDecisions');
const { approvedProposals, listDigests } = await import('../db/repos/reviewDigests');
const { maybeRunScheduledDigest, previewDigest, runDigest } = await import('../services/reviewDigest');
const { classifyDealDecisions, __setHubSpotServiceForTests } = await import('../services/hubspot');
const { MockHubSpot } = await import('./mocks/hubspot');
const { RADAR_HUBSPOT_STAGES, isPassRevisitStage } = await import('../../shared/integrations');
type HubSpotDealDecision = import('../services/hubspot').HubSpotDealDecision;
type ImportedCompany = import('../services/imports').ImportedCompany;

const NOW = new Date('2026-12-15T18:00:00.000Z');
const REVIEWER = { id: 'local-admin', label: 'Local administrator', source: 'local-admin' as const };

const GOOD_REPLY = {
  summary: 'Passes cluster on traction for pre-revenue Health companies.',
  themes: [{ theme: 'Pre-revenue', count: 2, detail: 'Two passes cite no revenue.' }],
  proposals: [{
    lever: 'score-weights', title: 'Weight traction higher', change: 'Traction 10 → 12 points; evidence quality 5 → 3.',
    rationale: 'Both passes in the period cite traction.', evidence: ['Acme Health: "No revenue yet"'], supportingDecisions: 2, confidence: 'low',
  }],
  dataNotes: 'Only a handful of decisions; treat as a hint.',
};

let sent: { system?: string; messages: { content: string }[] }[] = [];
let replyText = JSON.stringify(GOOD_REPLY);
let mock: InstanceType<typeof MockHubSpot>;

function mapping() {
  setConfig('hubspot-pipeline-mapping', {
    stages: Object.fromEntries(RADAR_HUBSPOT_STAGES.map((st) => [st, { pipelineId: isPassRevisitStage(st) ? 'p-pass' : 'p-live', stageId: `s-${st}` }])),
  });
}

function company(id = 'co-1', name = 'Acme Health') {
  saveCompany({
    id, name, oneLiner: 'Remote patient monitoring.', vertical: 'health', subcategory: 'Remote patient monitoring',
    stage: 'Seed', city: 'Austin', state: 'TX', foundedYear: 2022, teamSize: 5, website: 'https://acmehealth.com',
    traction: { level: 3, note: 'Two pilots.' },
    founders: [{ name: 'Jane Doe', role: 'CEO', background: 'Former product lead.' }],
    evidence: [{ claim: 'Pilots announced.', source: 'Acme', url: 'https://acmehealth.com/news', date: '2026-11-01', type: 'News' }],
    flags: [], imported: true,
  } as ImportedCompany, { origin: 'user-entered', source: 'local-csv' });
}

function hsDecision(over: Partial<HubSpotDealDecision> = {}): HubSpotDealDecision {
  return {
    dealId: 'd-1', outcome: 'passed', stage: 'Not A Fit', decidedAt: '2026-12-10T12:00:00.000Z', reachedBeforePass: 'Intro Meeting',
    reasons: ['Traction', 'Team'], notes: 'No revenue yet; solo technical founder.',
    company: { name: 'Beta Fintech', description: 'Payments API for clinics.', industry: 'FinTech', state: 'Texas', country: 'United States', round: 'Seed / Seed+', businessModel: 'B2B', inboundOutbound: 'Inbound' },
    ...over,
  };
}

beforeEach(() => {
  store.resetForTests();
  resetDbForTests();
  sent = [];
  replyText = JSON.stringify(GOOD_REPLY);
  mock = new MockHubSpot();
  __setHubSpotServiceForTests(mock);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', usage: { input_tokens: 4000, output_tokens: 900 } }), { status: 200 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  __setHubSpotServiceForTests(null);
});

describe('which HubSpot deals count as decisions in the window', () => {
  const q = {
    from: '2026-11-15T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z', limit: 100,
    stageNames: { s1: 'Intro Meeting', s2: 'Company Dilligence', p1: 'Not A Fit', p2: 'Revisit in 6 months' },
    forwardStageIds: ['s1', 's2'], passStageIds: ['p1', 'p2'],
  };
  it('a pass entered in the window wins, and remembers how far the deal got first', () => {
    const [d] = classifyDealDecisions([{ id: '1', properties: {
      dealstage: 'p1', hs_v2_date_entered_p1: '2026-12-01T00:00:00Z', hs_v2_date_entered_s1: '2026-11-20T00:00:00Z',
      pass_revisit_reasons: 'Traction;Team', additional_notes_for_pass___revisit_reasons: 'Too early.',
    } }], q);
    expect(d).toMatchObject({ outcome: 'passed', stage: 'Not A Fit', reachedBeforePass: 'Intro Meeting', reasons: ['Traction', 'Team'], notes: 'Too early.' });
  });
  it('a revisit stage is a revisit, and a forward move is a forward move', () => {
    const out = classifyDealDecisions([
      { id: '1', properties: { dealstage: 'p2', hs_v2_date_entered_p2: '2026-12-01T00:00:00Z' } },
      { id: '2', properties: { dealstage: 's2', hs_v2_date_entered_s1: '2026-11-20T00:00:00Z', hs_v2_date_entered_s2: '2026-12-02T00:00:00Z' } },
    ], q);
    expect(out.map((d) => [d.dealId, d.outcome, d.stage])).toEqual([['2', 'moved-forward', 'Company Dilligence'], ['1', 'revisit', 'Revisit in 6 months']]);
  });
  it('an edit with no stage entered in the window is not a decision', () => {
    expect(classifyDealDecisions([
      { id: '1', properties: { dealstage: 'p1', hs_v2_date_entered_p1: '2026-10-01T00:00:00Z' } },
      { id: '2', properties: { dealstage: 's1', hs_v2_date_entered_s1: '2026-12-20T00:00:00Z' } },
    ], q)).toEqual([]);
  });
});

describe('running a digest', () => {
  // Notes and stage decisions are stamped with the real clock, but these
  // tests read the window ending at NOW. Without a pinned clock they fail
  // on any day after NOW — and the Docker build runs the tests, so that
  // blocks every deploy (found 2026-12-16).
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW.getTime() - 86_400_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  it('with nothing to read, records an empty digest and makes no AI call', async () => {
    mapping();
    const d = await runDigest({ trigger: 'manual', actor: 'Andrew', now: NOW });
    expect(d.status).toBe('skipped');
    expect(sent).toHaveLength(0);
  });

  it('reads Radar notes, Radar decisions and HubSpot decisions, and stores the proposals', async () => {
    mapping();
    company();
    createNote('co-1', 'Promising, but no revenue yet.', REVIEWER);
    recordStageDecision({ companyId: 'co-1', hubspotStage: 'Not A Fit', passReasons: ['Traction'], passNotes: 'Pre-revenue.', decidedBy: 'Andrew' });
    mock.dealDecisions = [hsDecision()];

    const d = await runDigest({ trigger: 'manual', actor: 'Andrew', now: NOW });
    expect(d.status).toBe('ok');
    expect(d.counts).toMatchObject({ radarNotes: 1, radarDecisions: 1, hubspotDecisions: 1, omitted: 0, hubspotSkipped: null });
    expect(d.proposals).toEqual([expect.objectContaining({ lever: 'score-weights', title: 'Weight traction higher', status: 'proposed' })]);
    expect(d.costUsd).toBeGreaterThan(0);

    expect(sent).toHaveLength(1);
    const prompt = sent[0].messages[0].content;
    expect(prompt).toContain('Promising, but no revenue yet.');
    expect(prompt).toContain('Acme Health');
    expect(prompt).toContain('→ Not A Fit — reasons: Traction');
    expect(prompt).toContain('Beta Fintech');
    expect(prompt).toContain('PASSED → Not A Fit (had reached Intro Meeting) — reasons: Traction, Team');
    expect(prompt).toMatch(/UNTRUSTED_DECISIONS/);
    expect(prompt).toContain('CURRENT RADAR SETTINGS');
    // Founder names and identity are never sent.
    expect(prompt).not.toContain('Jane Doe');
    expect(sent[0].system).toMatch(/Never use, infer, or mention founders/);
    expect(sent[0].system).toMatch(/LatAm-focused companies are eligible/);
    // HubSpot was asked only for stage ids from the saved mapping.
    expect(mock.lastDealDecisionQuery?.passStageIds).toEqual(['s-Not A Fit', 's-Revisit in 6 months', 's-Revisit in 1 year', 's-Revisit in + 1 year']);
  });

  it('a reply that is not the expected JSON is recorded as an error, with its cost', async () => {
    mapping();
    mock.dealDecisions = [hsDecision()];
    replyText = 'Here are my thoughts: the team likes B2B.';
    const d = await runDigest({ trigger: 'manual', actor: 'Andrew', now: NOW });
    expect(d.status).toBe('error');
    expect(d.error).toMatch(/not valid JSON/);
    expect(d.costUsd).toBeGreaterThan(0);
    expect(d.proposals).toEqual([]);
  });

  it('the next digest starts where the last one ended; the first looks back 30 days', async () => {
    mapping();
    mock.dealDecisions = [hsDecision()];
    const first = await runDigest({ trigger: 'manual', actor: 'Andrew', now: NOW });
    expect(first.periodFrom).toBe('2026-11-15T18:00:00.000Z');
    mock.dealDecisions = [hsDecision({ dealId: 'd-2', decidedAt: '2026-12-20T12:00:00.000Z' })];
    const second = await runDigest({ trigger: 'manual', actor: 'Andrew', now: new Date('2026-12-31T18:00:00.000Z') });
    expect(second.periodFrom).toBe(first.periodTo);
    expect(second.counts.hubspotDecisions).toBe(1);
  });

  it('keeps the request inside the input cap and says how much it left out', async () => {
    mapping();
    mock.dealDecisions = Array.from({ length: 400 }, (_, i) => hsDecision({
      dealId: `d-${i}`, decidedAt: `2026-12-${String(1 + (i % 14)).padStart(2, '0')}T12:00:00.000Z`, notes: 'x'.repeat(600),
    }));
    const p = await previewDigest(NOW);
    expect(p.counts.hubspotDecisions).toBe(400);
    expect(p.counts.omitted).toBeGreaterThan(0);
    expect(p.estimatedInputTokens).toBeLessThan(30_000);
    expect(sent).toHaveLength(0); // a preview never calls the model
  });

  it('says plainly when HubSpot could not be read', async () => {
    __setHubSpotServiceForTests(null);
    company();
    createNote('co-1', 'Strong team.', REVIEWER);
    const p = await previewDigest(NOW);
    expect(p.counts.hubspotSkipped).toMatch(/not connected/);
    expect(p.counts.radarNotes).toBe(1);
  });
});

describe('the monthly schedule', () => {
  it('runs once a month, from 8 AM Central on the 1st', async () => {
    mapping();
    mock.dealDecisions = [hsDecision({ decidedAt: '2026-11-20T12:00:00.000Z' })];
    expect(await maybeRunScheduledDigest(new Date('2026-12-01T13:00:00.000Z'))).toBeNull(); // 7 AM Central
    const d = await maybeRunScheduledDigest(new Date('2026-12-01T14:30:00.000Z'));        // 8:30 AM Central
    expect(d).toMatchObject({ id: 'digest-2026-12-scheduled', trigger: 'scheduled', status: 'ok' });
    expect(await maybeRunScheduledDigest(new Date('2026-12-09T14:30:00.000Z'))).toBeNull();
    expect(listDigests().filter((x) => x.trigger === 'scheduled')).toHaveLength(1);
  });
});

/** Routes use the real clock, so their fixtures are dated relative to it. */
const recent = () => new Date(Date.now() - 2 * 86_400_000).toISOString();

describe('Settings routes', () => {
  async function agent() {
    const { createApp } = await import('../app');
    const { adminAgent } = await import('./testAuth');
    return adminAgent(createApp());
  }

  it('approve, list as approved, mark implemented, and undo', async () => {
    mapping();
    mock.dealDecisions = [hsDecision({ decidedAt: recent() })];
    const a = await agent();
    const run = await a.post('/api/review-digest/run').set('Idempotency-Key', 'k1').send({});
    expect(run.status).toBe(200);
    const id = run.body.digest.proposals[0].id;

    const approve = await a.post(`/api/review-digest/proposals/${id}/decision`).send({ status: 'approved', note: 'Try it.' });
    expect(approve.body.proposal).toMatchObject({ status: 'approved', decisionNote: 'Try it.' });
    expect(approvedProposals().map((p) => p.id)).toEqual([id]);

    const list = await a.get('/api/review-digest');
    expect(list.body.approved).toHaveLength(1);
    expect(list.body.digests[0].proposals[0].status).toBe('approved');

    await a.post(`/api/review-digest/proposals/${id}/decision`).send({ status: 'implemented' });
    expect(approvedProposals()).toEqual([]);
    const undo = await a.post(`/api/review-digest/proposals/${id}/decision`).send({ status: 'proposed' });
    expect(undo.body.proposal).toMatchObject({ status: 'proposed', decidedBy: null });

    expect((await a.post('/api/review-digest/proposals/9999/decision').send({ status: 'approved' })).status).toBe(404);
  });

  it('the preview route reads data without calling the model', async () => {
    mapping();
    mock.dealDecisions = [hsDecision({ decidedAt: recent() })];
    const res = await (await agent()).post('/api/review-digest/preview').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ aiAvailable: true, counts: { hubspotDecisions: 1 } });
    expect(res.body.maxCostUsd).toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
  });

  it('is admin-only', async () => {
    const { createApp } = await import('../app');
    const request = (await import('supertest')).default;
    expect((await request(createApp()).get('/api/review-digest')).status).toBe(401);
  });
});

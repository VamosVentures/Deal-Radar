import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminAgent } from './testAuth';

/**
 * Integration tests for the REAL HubSpot client and the sync
 * routes — all network stubbed. Covers: create-once idempotency,
 * explicit-HubSpot-fields-win on update, failure recording + retry,
 * and the credentials-required admin status (no simulated success).
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HUBSPOT_ACCESS_TOKEN;
  vi.resetModules();
});

// ── Live client behavior (stubbed HubSpot API) ───────────────────

describe('LiveHubSpot (stubbed network)', () => {
  interface PortalState {
    companyExists: boolean;
    createCalls: number;
    patchBodies: Record<string, unknown>[];
    existingProperties: Record<string, string | null>;
    dealExists?: boolean;
    dealCreateCalls?: number;
    dealPatchBodies?: Record<string, unknown>[];
    /** Deals already attached to company HS-1 in HubSpot (e.g. from the founder form). */
    companyDeals?: { id: string; dealname: string; dealstage: string; createdate: string }[];
    noteBodies?: string[];
  }

  function stubPortal(state: PortalState) {
    state.dealCreateCalls ??= 0;
    state.dealPatchBodies ??= [];
    state.noteBodies ??= [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/crm/v3/objects/companies/search')) {
        return jsonResponse({ results: [] });
      }
      if (method === 'GET' && u.includes('/crm/v4/objects/companies/HS-1/associations/deals')) {
        // HubSpot's v4 associations API returns numeric ids.
        return jsonResponse({ results: (state.companyDeals ?? []).map((d) => ({ toObjectId: Number(d.id) })) });
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/deals/batch/read')) {
        const ids = (JSON.parse(String(init?.body ?? '{}')).inputs as { id: string }[]).map((i) => i.id);
        return jsonResponse({
          results: (state.companyDeals ?? []).filter((d) => ids.includes(d.id)).map((d) => ({ id: d.id, properties: d })),
        });
      }
      if (u.includes('/crm/v3/objects/contacts/search')) return jsonResponse({ results: [] });
      if (method === 'GET' && u.includes('/crm/v3/objects/companies/HS-1')) {
        return jsonResponse({ properties: state.existingProperties });
      }
      if (method === 'PATCH' && u.includes('/crm/v3/objects/companies/HS-1')) {
        state.patchBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonResponse({ id: 'HS-1' });
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/companies')) {
        state.createCalls += 1;
        state.companyExists = true;
        return jsonResponse({ id: 'HS-1' });
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/contacts')) return jsonResponse({ id: 'CT-1' });
      if (method === 'PATCH' && u.includes('/crm/v3/objects/deals/DL-1')) {
        state.dealPatchBodies!.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonResponse({ id: 'DL-1' });
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/deals')) {
        state.dealCreateCalls! += 1;
        state.dealExists = true;
        return jsonResponse({ id: 'DL-1' });
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/notes')) {
        state.noteBodies!.push(String(JSON.parse(String(init?.body ?? '{}')).properties?.hs_note_body ?? ''));
        return jsonResponse({ id: 'NOTE-1' });
      }
      if (method === 'PUT' && u.includes('/associations/')) return jsonResponse({});
      if (u.endsWith('/crm/v3/objects/companies?limit=1')) return jsonResponse({ results: [] });
      throw new Error(`Unexpected request in test: ${method} ${u}`);
    }));
  }

  async function liveService() {
    process.env.HUBSPOT_ACCESS_TOKEN = 'test-live-token';
    vi.resetModules();
    const store = (await import('../lib/store')).store;
    store.resetForTests();
    const mod = await import('../services/hubspot');
    return mod;
  }

  const company = (over: Record<string, unknown> = {}) => ({
    name: 'Radar Derived Name', domain: 'radar.example.com', website: 'https://radar.example.com',
    city: 'Austin', state: 'TX', country: 'United States',
    description: 'Derived description.', industry: 'Health & Wellness',
    roundCurrentlyRaising: null, totalRaisingForRound: null, acceleratorParticipation: null,
    diverseGroup: null, diverseGroupOther: null, businessModel: null,
    immigrantBackground: null, previousCompanyName: null, founders: [],
    dealRadarId: 'c-live-1', dealRadarUrl: 'http://localhost:5173/?company=c-live-1',
    ...over,
  });
  const deal = () => ({
    companyName: 'Radar Derived Name', fitScore: 8, recommendation: 'Track', vertical: 'Health & Wellness',
    stage: 'Seed', scoreBreakdown: [], rationale: 'r', risks: 'none', evidenceQualityScore: 3,
    policyException: null, sourcingStatus: 'Surfaced', dateSurfaced: '2026-07-01',
    dealRadarId: 'c-live-1',
    dealRadarUrl: 'http://localhost:5173/?company=c-live-1',
    scoreExplanation: 'explained', approvedBy: 'DR', approvalDate: '2026-07-18', sourceUrls: ['https://example.com/e1'],
  });

  /**
   * There is no HubSpot-side property (like the old vamos_deal_radar_id)
   * for syncCompany to search by, so a create-new call with no
   * existingRecordId/existingDealId always creates — it never guesses
   * at a prior record. Deduplication instead happens one layer up:
   * checkDuplicate's domain/name tiers run before the reviewer confirms
   * a sync, and server/routes/hubspot.ts's performSync passes the
   * radar record's own persisted hubspot_company_id/hubspot_deal_id as
   * existingRecordId/existingDealId once a first sync has happened —
   * see the 'reuses a persisted hubspot_deal_id directly' test below.
   */
  it('create-new with no existing id always creates — syncCompany itself never searches for a prior record', async () => {
    const state: PortalState = { companyExists: false, createCalls: 0, patchBodies: [], existingProperties: {} };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const svc = hubspotService();
    const args = {
      company: company(), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'create-new' as const, existingRecordId: null, existingDealId: null,
    };
    const first = await svc.syncCompany(args);
    expect(first.action).toBe('created');
    const second = await svc.syncCompany(args); // repeated click, still create-new, no id supplied
    expect(second.action).toBe('created');
    expect(state.createCalls).toBe(2);
    expect(state.dealCreateCalls).toBe(2);
  });

  it('reuses a persisted hubspot_deal_id directly (PATCH, no search) when the caller supplies it', async () => {
    const state: PortalState = { companyExists: true, createCalls: 0, patchBodies: [], existingProperties: {}, dealExists: true };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-2', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: 'DL-1',
    });
    expect(result.dealId).toBe('DL-1');
    expect(state.dealCreateCalls).toBe(0); // never POSTs when the deal id is already known
    expect(state.dealPatchBodies).toHaveLength(1);
    expect(state.dealPatchBodies![0].properties as Record<string, unknown>).toMatchObject({ dealstage: 's-2', pipeline: 'p-1' });
  });

  /**
   * A radar record's locally-persisted hubspot_company_id/hubspot_deal_id
   * link can go stale if the linked record was deleted directly in
   * HubSpot (e.g. a test record removed by hand after syncing) — the
   * PATCH then 404s. That must recover by creating a fresh record, not
   * fail the sync outright and leave the company un-syncable forever.
   */
  it('recovers from a 404 on update by creating a fresh company and deal — the link was stale, not wrong', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'PATCH' && u.includes('/crm/v3/objects/companies/GONE-1')) {
        return jsonResponse({ status: 'error', message: 'resource not found' }, 404);
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/companies')) return jsonResponse({ id: 'HS-NEW' });
      if (method === 'PATCH' && u.includes('/crm/v3/objects/deals/GONE-2')) {
        return jsonResponse({ status: 'error', message: 'resource not found' }, 404);
      }
      if (method === 'POST' && u.endsWith('/crm/v3/objects/deals')) return jsonResponse({ id: 'DL-NEW' });
      if (method === 'POST' && u.endsWith('/crm/v3/objects/contacts')) return jsonResponse({ id: 'CT-1' });
      if (method === 'POST' && u.endsWith('/crm/v3/objects/notes')) return jsonResponse({ id: 'NOTE-1' });
      if (method === 'PUT' && u.includes('/associations/')) return jsonResponse({});
      throw new Error(`Unexpected request in test: ${method} ${u}`);
    }));
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'GONE-1', existingDealId: 'GONE-2',
    });
    expect(result.companyId).toBe('HS-NEW');
    expect(result.dealId).toBe('DL-NEW');
    expect(result.action).toBe('created'); // honestly reports what actually happened, not what was requested
  });

  it('a later Radar-stage change updates the same HubSpot deal\'s stage rather than creating a new one', async () => {
    const state: PortalState = { companyExists: false, createCalls: 0, patchBodies: [], existingProperties: {} };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const svc = hubspotService();
    const first = await svc.syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 'stage-surfaced', pipelineId: 'p-1', resolution: 'create-new', existingRecordId: null, existingDealId: null,
    });
    const second = await svc.syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 'stage-approved', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: first.companyId, existingDealId: first.dealId,
    });
    expect(second.dealId).toBe(first.dealId);
    expect(state.dealCreateCalls).toBe(1); // exactly one deal ever created
    const lastPatch = state.dealPatchBodies![state.dealPatchBodies!.length - 1].properties as Record<string, unknown>;
    expect(lastPatch.dealstage).toBe('stage-approved');
  });

  it('explicit HubSpot fields win on update: geography and core fields are never overwritten', async () => {
    const state: PortalState = {
      companyExists: true,
      createCalls: 0,
      patchBodies: [],
      existingProperties: {
        name: 'HubSpot Explicit Name', domain: 'explicit.example.com', website: 'https://explicit.example.com',
        city: 'Boston', state_: 'MA', country_: 'United States', description: 'Explicit description written in HubSpot.',
      },
    };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company({ city: 'Austin', state: 'TX' }), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: null,
    });
    expect(result.action).toBe('updated');
    const patch = state.patchBodies[0].properties as Record<string, unknown>;
    // Explicit HubSpot values preserved — no inferred/derived overwrite:
    for (const preserved of ['name', 'domain', 'website', 'city', 'state_', 'country_', 'description']) {
      expect(patch).not.toHaveProperty(preserved);
    }
    // Founder slots and the outbound-sourcing fact are Deal Radar's own
    // authoritative data, so they ARE always refreshed:
    expect(patch.inbound_outbound).toBe('Outbound');
  });

  it('fills empty HubSpot fields while preserving the non-empty ones', async () => {
    const state: PortalState = {
      companyExists: true,
      createCalls: 0,
      patchBodies: [],
      existingProperties: {
        name: 'HubSpot Explicit Name', domain: null, website: '', // empty → ours may fill
        city: 'Boston', state_: 'MA', country_: null, description: null,
      },
    };
    stubPortal(state);
    const { hubspotService } = await liveService();
    await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: null,
    });
    const patch = state.patchBodies[0].properties as Record<string, unknown>;
    expect(patch).not.toHaveProperty('name');   // explicit → preserved
    expect(patch).not.toHaveProperty('city');   // explicit geography → never overwritten
    expect(patch).not.toHaveProperty('state_');
    expect(patch.domain).toBe('radar.example.com');   // empty → filled from recorded facts
    expect(patch.website).toBe('https://radar.example.com');
    expect(patch.description).toBe('Derived description.');
  });

  // ── One deal per company (Andrew, 2026-12-02) ──────────────────
  // The founder form always creates a company AND a deal. Linking a
  // Radar company to that existing company must reuse its deal, never
  // add a second one — and must leave that deal as the team set it.

  it('linking to an existing company that already has a deal reuses that deal: no second deal, no change to it', async () => {
    const state: PortalState = {
      companyExists: true, createCalls: 0, patchBodies: [], existingProperties: {},
      companyDeals: [{ id: '501', dealname: 'Founder Form Name', dealstage: 'not-a-fit', createdate: '2025-03-01T00:00:00Z' }],
    };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company(), contacts: [], deal: { ...deal(), passRevisitReasons: ['Traction'], passRevisitNotes: 'Too early' },
      stageId: 'intro-meeting', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: null,
    });
    expect(result.dealId).toBe('501');
    expect(result.dealAction).toBe('linked-existing');
    expect(result.action).toBe('updated');
    expect(state.dealCreateCalls).toBe(0);
    expect(state.dealPatchBodies).toHaveLength(0); // stage, pipeline, name, owner all untouched
    expect(state.noteBodies![0]).toContain('no new deal was created');
    expect(state.noteBodies![0]).toContain("Reviewer's pass/revisit reasons: Traction — Too early");
  });

  it('when the existing company has several deals, the newest one is reused', async () => {
    const state: PortalState = {
      companyExists: true, createCalls: 0, patchBodies: [], existingProperties: {},
      companyDeals: [
        { id: '501', dealname: 'Old', dealstage: 's', createdate: '2024-01-01T00:00:00Z' },
        { id: '502', dealname: 'Newest', dealstage: 's', createdate: '2026-06-01T00:00:00Z' },
      ],
    };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: null,
    });
    expect(result.dealId).toBe('502');
    expect(state.dealCreateCalls).toBe(0);
  });

  it('an existing company with no deal gets one created, as before', async () => {
    const state: PortalState = { companyExists: true, createCalls: 0, patchBodies: [], existingProperties: {}, companyDeals: [] };
    stubPortal(state);
    const { hubspotService } = await liveService();
    const result = await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-1', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: null,
    });
    expect(result.dealAction).toBe('created');
    expect(state.dealCreateCalls).toBe(1);
    expect(state.noteBodies![0]).not.toContain('no new deal was created');
  });

  it('a later resync of a deal Deal Radar already linked keeps that deal\'s name', async () => {
    const state: PortalState = { companyExists: true, createCalls: 0, patchBodies: [], existingProperties: {}, dealExists: true };
    stubPortal(state);
    const { hubspotService } = await liveService();
    await hubspotService().syncCompany({
      company: company(), contacts: [], deal: deal(),
      stageId: 's-2', pipelineId: 'p-1', resolution: 'update-existing', existingRecordId: 'HS-1', existingDealId: 'DL-1',
    });
    const props = state.dealPatchBodies![0].properties as Record<string, unknown>;
    expect(props).not.toHaveProperty('dealname');
    expect(props).not.toHaveProperty('hubspot_owner_id');
  });
});

describe('LiveHubSpot duplicate check (stubbed network)', () => {
  /**
   * A portal with company 900 ("Acme", one founder-form deal) whose
   * founder contact 77 is linked to it, and contact 78 linked to nothing.
   */
  function stubDuplicatePortal(opts: { domainHit: boolean }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.endsWith('/crm/v3/objects/companies/search')) {
        const prop = body.filterGroups[0].filters[0].propertyName;
        return jsonResponse({
          results: opts.domainHit && prop === 'domain' ? [{ id: '900', properties: { name: 'Acme', domain: 'acme.com' } }] : [],
        });
      }
      if (u.endsWith('/crm/v3/objects/contacts/search')) {
        const email = body.filterGroups[0].filters[0].value;
        if (email === 'linked@acme.com') return jsonResponse({ results: [{ id: '77', properties: { email, firstname: 'Ana', lastname: 'Linked' } }] });
        if (email === 'loose@acme.com') return jsonResponse({ results: [{ id: '78', properties: { email, firstname: 'Lu', lastname: 'Loose' } }] });
        return jsonResponse({ results: [] });
      }
      if (u.includes('/crm/v4/objects/contacts/77/associations/companies')) return jsonResponse({ results: [{ toObjectId: 900 }] });
      if (u.includes('/crm/v4/objects/contacts/78/associations/companies')) return jsonResponse({ results: [] });
      if (method === 'GET' && u.includes('/crm/v3/objects/companies/900')) return jsonResponse({ id: '900', properties: { name: 'Acme', domain: 'acme.com' } });
      if (u.includes('/crm/v4/objects/companies/900/associations/deals')) return jsonResponse({ results: [{ toObjectId: 555 }] });
      if (u.endsWith('/crm/v3/objects/deals/batch/read')) {
        return jsonResponse({ results: [{ id: '555', properties: { dealname: 'Acme', dealstage: 'stage-naf', createdate: '2025-03-01T00:00:00Z' } }] });
      }
      if (u.endsWith('/crm/v3/pipelines/deals')) {
        return jsonResponse({ results: [{ id: 'p', label: 'Passed', stages: [{ id: 'stage-naf', label: 'Not A Fit' }] }] });
      }
      throw new Error(`Unexpected request in test: ${method} ${u}`);
    }));
  }

  async function liveService() {
    process.env.HUBSPOT_ACCESS_TOKEN = 'test-live-token';
    vi.resetModules();
    return (await import('../services/hubspot')).hubspotService();
  }

  it('a company match shows the deal it already has, with its stage name', async () => {
    stubDuplicatePortal({ domainHit: true });
    const matches = await (await liveService()).checkDuplicate({ name: 'Acme', domain: 'acme.com' });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ recordId: '900', recordType: 'company', matchedOn: 'domain' });
    expect(matches[0].existingDeal).toMatchObject({ id: '555', name: 'Acme', stage: 'Not A Fit' });
  });

  it('a founder-email match points at the founder\'s company, not the contact', async () => {
    stubDuplicatePortal({ domainHit: false });
    const matches = await (await liveService()).checkDuplicate({
      name: 'Acme Renamed', domain: null, founderEmails: ['linked@acme.com', 'loose@acme.com'],
    });
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ recordId: '900', recordType: 'company', matchedOn: 'founder-email' });
    expect(matches[0].existingDeal?.id).toBe('555');
    // A founder linked to no company stays a contact — there is no company to update.
    expect(matches[1]).toMatchObject({ recordId: '78', recordType: 'contact', existingDeal: null });
  });
});

// ── Failure recording + retry (route level, flaky fixture) ───────

describe('sync failure recording and retry', () => {
  beforeEach(async () => {
    const { store } = await import('../lib/store');
    const { resetIdempotencyForTests } = await import('../lib/guard');
    store.resetForTests();
    resetIdempotencyForTests();
  });

  it('records the failure with its payload, lists it, and retry succeeds', async () => {
    const { createApp } = await import('../app');
    const { __setHubSpotServiceForTests } = await import('../services/hubspot');
    const { installTestPipelineMapping, uninstallMockIntegrations } = await import('./mocks/install');
    const { MockHubSpot } = await import('./mocks/hubspot');

    // A fixture that fails ONCE (e.g. transient 502), then behaves.
    const inner = new MockHubSpot();
    let failures = 1;
    __setHubSpotServiceForTests(new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'syncCompany' && failures > 0) {
          return async () => {
            failures -= 1;
            throw Object.assign(new Error('HubSpot returned 502. Transient upstream error.'), { status: 502 });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }));
    installTestPipelineMapping();

    const app = createApp();
    const payload = {
      company: {
        name: 'Retry Co', domain: null, website: null, city: 'Austin', state: 'TX', country: 'United States',
        description: 'x', industry: 'FinTech',
        dealRadarId: 'c-retry', dealRadarUrl: 'http://localhost:5173',
      },
      contacts: [],
      deal: {
        companyName: 'Retry Co', fitScore: 6, recommendation: 'Track', vertical: 'FinTech', stage: 'Seed',
        scoreBreakdown: [], rationale: '', risks: '', evidenceQualityScore: 2, policyException: null,
        sourcingStatus: 'Surfaced', dateSurfaced: '2026-07-01',
        dealRadarId: 'c-retry', dealRadarUrl: 'http://localhost:5173',
      },
      radarStage: 'To Be Reviewed', duplicateResolution: 'create-new', existingRecordId: null,
    };

    const agent = await adminAgent(app);

    // First attempt fails — recorded honestly, nothing pretends success.
    const failed = await agent.post('/api/hubspot/sync-company').send(payload);
    expect(failed.status).toBe(502);

    const queue = await agent.get('/api/hubspot/failed-syncs');
    expect(queue.body.failed).toHaveLength(1);
    expect(queue.body.failed[0].companyId).toBe('c-retry');
    expect(queue.body.failed[0].detail).toMatch(/502/);

    // Retry re-runs the STORED payload through the same path.
    const retried = await agent.post('/api/hubspot/retry-sync').send({ companyId: 'c-retry' });
    expect(retried.status).toBe(200);
    expect(retried.body.action).toBe('created');

    // Latest outcome is now ok → retry queue is empty.
    const queueAfter = await agent.get('/api/hubspot/failed-syncs');
    expect(queueAfter.body.failed).toHaveLength(0);

    const { listHubspotSyncHistory } = await import('../db/repos/operations');
    const history = listHubspotSyncHistory('c-retry');
    expect(history.map((h) => h.outcome)).toEqual(['ok', 'error']); // newest first

    uninstallMockIntegrations();
  });

  it('retry with no failed sync on record returns an honest 404', async () => {
    const { createApp } = await import('../app');
    const app = createApp();
    const agent = await adminAgent(app);
    const res = await agent.post('/api/hubspot/retry-sync').send({ companyId: 'never-synced' });
    expect(res.status).toBe(404);
  });
});

// ── Admin status: credentials required, never simulated ──────────

describe('admin status without credentials', () => {
  it('reports each unconfigured connector in its own words, with presence booleans only', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('api.github.com/rate_limit')) {
        return jsonResponse({ resources: { core: { remaining: 55, limit: 60, reset: 1780000000 } } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const { store } = await import('../lib/store');
    const { resetAdminHealthCacheForTests } = await import('../routes/admin');
    store.resetForTests();
    resetAdminHealthCacheForTests();
    const { createApp } = await import('../app');
    const app = createApp();
    const agent = await adminAgent(app);

    const res = await agent.get('/api/admin/status');
    expect(res.status).toBe(200);
    expect(res.body.database.ok).toBe(true);
    expect(res.body.database.engine).toContain('SQLite');
    // Connected ONLY after a real health check succeeded (stubbed GitHub here).
    expect(res.body.connectors.github.status).toBe('Connected');
    expect(res.body.connectors.github.detail).toContain('55/60');
    // Real implementations without credentials say so — no simulated success.
    // HubSpot stays optional and keeps the generic wording; the two that
    // cannot run in a local review build name the actual blocker instead,
    // so a reviewer is never left guessing whether a feature is broken.
    expect(res.body.connectors.hubspot.status).toBe('Implemented — credentials required');
    expect(res.body.connectors.outlook.status).toBe('Awaiting Microsoft administrator configuration');
    expect(res.body.connectors.ai.status).toBe('Not enabled for this local pilot');
    // Neither may imply a connection exists.
    expect(res.body.connectors.outlook.detail).toMatch(/not connected/i);
    expect(res.body.connectors.ai.detail).toMatch(/no paid API is called/i);
    // Presence booleans only — never secret values.
    expect(res.body.credentials.hubspotPrivateAppToken).toBe(false);
    expect(res.body.credentials.microsoftEntraApp).toBe(false);
    for (const v of Object.values(res.body.credentials)) expect(typeof v).toBe('boolean');
    expect(res.body.sourcing.lastRun).toBeNull();
    expect(res.body.sourcing.recordsRetrieved).toBe(0);
  });
});

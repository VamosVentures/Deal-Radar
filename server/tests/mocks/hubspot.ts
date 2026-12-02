import { store, type MockHubSpotObject } from '../../lib/store';
import { audit } from '../../lib/guard';
import {
  buildCompanyProperties,
  buildContactProperties,
  buildDealProperties,
  buildSyncNoteBody,
  type DealDecisionQuery,
  type DuplicateCheckInput,
  type HubSpotDealDecision,
  type HubSpotService,
  type HubSpotSearchHit,
} from '../../services/hubspot';
import {
  normalizeCompanyName,
  normalizeDomain,
  RADAR_HUBSPOT_STAGES,
  type DuplicateMatch,
  type HubSpotPipelineInfo,
  type SyncResult,
} from '../../../shared/integrations';

/**
 * TEST FIXTURE ONLY. An in-memory HubSpot used by the automated tests
 * to exercise the full HTTP workflow without a real portal. This class
 * is never used by the running application — production resolves to
 * the live client or an honest "not connected" error.
 */
export class MockHubSpot implements HubSpotService {
  mode = 'mock' as const;

  async verifyConnection() {
    return {
      ok: true,
      detail: 'Test fixture: in-memory HubSpot store responded. No real HubSpot connection was verified.',
    };
  }

  async search(query: string, type: 'companies' | 'contacts' | 'deals'): Promise<HubSpotSearchHit[]> {
    const q = query.trim().toLowerCase();
    const objType = type === 'companies' ? 'company' : type === 'contacts' ? 'contact' : 'deal';
    return store.raw.mockHubSpot
      .filter((o) => o.type === objType)
      .filter((o) => JSON.stringify(o.properties).toLowerCase().includes(q))
      .slice(0, 8)
      .map((o) => ({
        recordId: o.id,
        type: objType as 'company' | 'contact' | 'deal',
        title: String(o.properties.name ?? `${o.properties.firstname ?? ''} ${o.properties.lastname ?? ''}`.trim()),
        subtitle: String(o.properties.domain ?? o.properties.email ?? '—'),
        url: null,
        demo: true,
      }));
  }

  /** Same rule as the live client: a company's newest associated deal, or null. */
  private companyDeal(companyId: string): MockHubSpotObject | null {
    const company = store.raw.mockHubSpot.find((o) => o.id === companyId && o.type === 'company');
    if (!company) return null;
    return store.raw.mockHubSpot
      .filter((o) => o.type === 'deal' && company.associations.includes(o.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  }

  async checkDuplicate(input: DuplicateCheckInput): Promise<DuplicateMatch[]> {
    const companies = store.raw.mockHubSpot.filter((o) => o.type === 'company');
    const asMatch = (o: MockHubSpotObject, matchedOn: DuplicateMatch['matchedOn']): DuplicateMatch => {
      const d = this.companyDeal(o.id);
      return {
        recordId: o.id,
        name: String(o.properties.name ?? ''),
        domain: (o.properties.domain as string | null) ?? null,
        matchedOn,
        recordType: 'company',
        existingDeal: d ? { id: d.id, name: String(d.properties.dealname ?? ''), stage: String(d.properties.dealstage ?? ''), url: null } : null,
        url: null, // fixture — no real HubSpot record exists, so no link is fabricated
        demo: true,
      };
    };

    // Same tier order as the live client.
    const nDomain = normalizeDomain(input.domain);
    if (nDomain) {
      const byDomain = companies.filter((o) => normalizeDomain(String(o.properties.domain ?? '')) === nDomain);
      if (byDomain.length > 0) return byDomain.map((o) => asMatch(o, 'domain'));
    }
    const nName = normalizeCompanyName(input.name);
    const byName = companies.filter((o) => normalizeCompanyName(String(o.properties.name ?? '')) === nName);
    if (byName.length > 0) return byName.map((o) => asMatch(o, 'name'));

    const emails = new Set((input.founderEmails ?? []).map((e) => e.toLowerCase()));
    if (emails.size > 0) {
      // Same as live: a founder contact resolves to its company when it has one.
      const out: DuplicateMatch[] = [];
      for (const o of store.raw.mockHubSpot.filter((x) => x.type === 'contact' && emails.has(String(x.properties.email ?? '').toLowerCase()))) {
        const co = companies.find((c) => c.associations.includes(o.id));
        if (co) {
          if (!out.some((m) => m.recordId === co.id)) out.push(asMatch(co, 'founder-email'));
          continue;
        }
        out.push({
          recordId: o.id,
          name: `Contact: ${o.properties.firstname ?? ''} ${o.properties.lastname ?? ''} (${o.properties.email})`.trim(),
          domain: null,
          matchedOn: 'founder-email',
          recordType: 'contact',
          existingDeal: null,
          url: null,
          demo: true,
        });
      }
      return out;
    }
    return [];
  }

  async getPipelines(): Promise<HubSpotPipelineInfo[]> {
    return [
      {
        id: 'test-pipeline',
        label: 'Test fixture pipeline (not a real HubSpot pipeline)',
        stages: RADAR_HUBSPOT_STAGES.map((s) => ({
          id: `test-${s.toLowerCase().replace(/\s+/g, '-')}`,
          label: s,
        })),
      },
    ];
  }

  private put(
    type: MockHubSpotObject['type'],
    properties: Record<string, string | number | null>,
    existingId?: string | null,
  ): MockHubSpotObject {
    const now = new Date().toISOString();
    if (existingId) {
      const found = store.raw.mockHubSpot.find((o) => o.id === existingId);
      if (found) {
        found.properties = { ...found.properties, ...properties };
        found.updatedAt = now;
        store.save();
        return found;
      }
    }
    const obj: MockHubSpotObject = {
      id: store.nextId(`mock-${type}`),
      type,
      properties,
      associations: [],
      createdAt: now,
      updatedAt: now,
    };
    store.raw.mockHubSpot.push(obj);
    store.save();
    return obj;
  }

  async syncCompany(args: Parameters<HubSpotService['syncCompany']>[0]): Promise<SyncResult> {
    const { company, contacts, deal, stageId, pipelineId, resolution, existingRecordId, existingDealId } = args;
    // Same idempotency as the live client: a radar record synced before
    // updates via the caller's own persisted link — no HubSpot-side
    // property to search by instead.
    const targetId = resolution === 'update-existing' ? existingRecordId : null;
    const updating = !!targetId;
    const companyObj = this.put(
      'company',
      buildCompanyProperties(company),
      targetId,
    );
    const contactObjs = contacts.map((c) => {
      // Reuse an existing mock contact with the same email to avoid duplicates.
      const email = c.email;
      const existing = email
        ? store.raw.mockHubSpot.find(
            (o) => o.type === 'contact' && o.properties.email === email,
          )
        : undefined;
      return this.put('contact', buildContactProperties(c), existing?.id ?? null);
    });
    const dealTargetId = existingDealId;
    const dealUpdating = !!dealTargetId;
    // Same one-deal-per-company rule as live: an existing company's own
    // deal is reused and left untouched.
    const adopted = updating && !dealTargetId ? this.companyDeal(companyObj.id) : null;
    const dealProps = buildDealProperties(deal, stageId, pipelineId) as Record<string, string | number | null>;
    if (dealUpdating) { delete dealProps.hubspot_owner_id; delete dealProps.dealname; }
    const dealObj = adopted ?? this.put('deal', dealProps, dealTargetId);
    const dealAction: SyncResult['dealAction'] = adopted ? 'linked-existing' : dealUpdating ? 'updated' : 'created';

    dealObj.associations = Array.from(new Set([...dealObj.associations, companyObj.id, ...contactObjs.map((o) => o.id)]));
    companyObj.associations = Array.from(
      new Set([...companyObj.associations, dealObj.id, ...contactObjs.map((o) => o.id)]),
    );

    // Provenance + everything with no property home — a Note, same as live.
    const noteObj = this.put('note', { hs_note_body: buildSyncNoteBody(deal, updating, !!adopted), hs_timestamp: new Date().toISOString() }, null);
    noteObj.associations = [companyObj.id, dealObj.id];
    companyObj.associations = Array.from(new Set([...companyObj.associations, noteObj.id]));
    dealObj.associations = Array.from(new Set([...dealObj.associations, noteObj.id]));
    store.save();

    audit({
      provider: 'hubspot', mode: 'local',
      action: updating ? 'update-company' : 'create-company',
      subject: company.dealRadarId, outcome: 'ok',
      detail: `Test fixture: simulated ${updating ? 'update of' : 'creation of'} company, ${contactObjs.length} contact(s), deal ${dealAction}`,
    });

    return {
      demo: true,
      companyId: companyObj.id,
      companyUrl: null, // no real record — never fabricate a HubSpot link
      contactIds: contactObjs.map((o) => o.id),
      dealId: dealObj.id,
      dealUrl: null,
      action: updating ? 'updated' : 'created',
      dealAction,
      message: 'Test fixture: simulated HubSpot sync. No real HubSpot records were created.',
    };
  }

  async logActivity(args: { companyRecordId: string; note: string }) {
    const note = this.put('note', { body: args.note, about: args.companyRecordId }, null);
    const target = store.raw.mockHubSpot.find((o) => o.id === args.companyRecordId);
    if (target) {
      target.associations.push(note.id);
      store.save();
    }
    audit({
      provider: 'hubspot', mode: 'local', action: 'log-activity',
      subject: args.companyRecordId, outcome: 'ok',
      detail: 'Test fixture: simulated HubSpot note',
    });
    return { noteId: note.id, demo: true };
  }

  /** Decisions the test wants the digest to see; the real portal is never touched. */
  dealDecisions: HubSpotDealDecision[] = [];
  /** The last query the digest sent, for assertions. */
  lastDealDecisionQuery: DealDecisionQuery | null = null;

  async listDealDecisions(q: DealDecisionQuery): Promise<HubSpotDealDecision[]> {
    this.lastDealDecisionQuery = q;
    return this.dealDecisions
      .filter((d) => d.decidedAt >= q.from && d.decidedAt < q.to)
      .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
      .slice(0, q.limit);
  }
}

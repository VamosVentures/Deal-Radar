import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '../lib/store';
import { resetDbForTests, getDb } from '../db/client';

/**
 * The four proposals from the December 2026 review digest, approved by
 * Andrew on 2026-12-01:
 *   1. do not include acquired or dead companies (YC adapter + weekly
 *      company status check),
 *   2. (HELD by Andrew) an unknown-stage cap — so a company with no known
 *      stage can still be High-Fit; a test below guards that,
 *   3. Frontier no longer searches YC for "earth observation data platform",
 *   4. Frontier cybersecurity / construction companies are flagged.
 */

// The status check's two network reads, controlled per test.
const net = vi.hoisted(() => ({
  website: 'ok' as 'ok' | 'unreachable' | 'parked' | 'thin',
  yc: [] as { name: string; website?: string; status?: string }[],
}));
vi.mock('../services/issuerQualification', async (orig) => {
  const actual = await orig<typeof import('../services/issuerQualification')>();
  return {
    ...actual,
    verifyWebsite: vi.fn(async (url: string) => ({
      verified: net.website === 'ok', url, level: net.website === 'ok' ? 'operating' : net.website,
      signals: [], parked: net.website === 'parked', thin: net.website === 'thin', detail: `test: ${net.website}`,
    })),
  };
});
vi.mock('../sourcing/politeness', async (orig) => {
  const actual = await orig<typeof import('../sourcing/politeness')>();
  return {
    ...actual,
    politeFetch: vi.fn(async (url: string) => (url.includes('api.ycombinator.com')
      ? { ok: true, status: 200, body: JSON.stringify({ companies: net.yc }), fromCache: false, requests: 1 }
      : actual.politeFetch(url))),
  };
});

const { scoreCompany } = await import('../../src/lib/scoring');
const { queryTermsFor } = await import('../sourcing/verticalQueries');
const { ycAdapter } = await import('../sourcing/adapters/ycombinator');
const { saveCompany, setCompanyMeta } = await import('../db/repos/companies');
const {
  checkCompany, decideVerdict, excludedByStatusCheck, keepCompany, runStatusCheck,
} = await import('../services/companyStatusCheck');
const { isQuarantined } = await import('../services/issuerQualification');
type Company = import('../../src/types').Company;
type ImportedCompany = import('../services/imports').ImportedCompany;

const strong: Company = {
  id: 'co', name: 'Strongco', oneLiner: 'Workflow software for hospital billing teams.', vertical: 'health',
  subcategory: 'Personalized care (AI / tech-enabled)', stage: 'Seed', city: 'Austin', state: 'TX', foundedYear: 2024, teamSize: 6,
  raising: '$2M', lastFundingDate: '2026-10-01', accelerator: 'Y Combinator (S26)',
  traction: { level: 9, note: 'Paid pilots at three health systems.' },
  founders: [
    { name: 'A. Founder', role: 'CEO', background: 'Previously founded and exited a health startup; former product lead.', identity: { latinoLed: true, basis: 'Self-identified', source: 'Test' } },
    { name: 'B. Founder', role: 'CTO', background: 'Engineer.' },
  ],
  evidence: [
    { claim: 'Form D filed.', source: 'SEC', url: 'https://example.com/d', date: '2026-11-20', type: 'Filing' },
    { claim: 'Pilot announced.', source: 'News', url: 'https://example.com/n', date: '2026-11-25', type: 'News' },
  ],
  flags: [],
};
const NOW = new Date('2026-12-02T12:00:00Z');

describe('#2 held: an unknown stage does NOT cap the score (Andrew, 2026-12-01)', () => {
  it('a company with no known stage can still be High-Fit', () => {
    const unknown = scoreCompany({ ...strong, stage: 'Unknown' }, NOW);
    expect(unknown.score).toBeGreaterThanOrEqual(8);
    expect(unknown.explanation).not.toMatch(/Capped/);
    expect(scoreCompany({ ...strong, stage: 'Stage conflict — manual review required' }, NOW).score).toBeGreaterThanOrEqual(8);
  });
});

describe('#3 and #4 Frontier', () => {
  it('no longer searches YC for earth observation; the grants term stays', () => {
    expect(queryTermsFor('frontier', 'yc')).not.toContain('earth observation data platform');
    expect(queryTermsFor('frontier', 'grants')).toContain('geospatial analytics defense contract');
  });
  it('flags Frontier cybersecurity and construction companies for partner review, without changing the score', () => {
    const frontier = { ...strong, vertical: 'frontier' as const, subcategory: 'Perception & control systems' };
    for (const oneLiner of ['Autonomous cybersecurity for industrial control systems.', 'Robots that automate construction sites.']) {
      const fit = scoreCompany({ ...frontier, oneLiner }, NOW);
      expect(fit.exceptions.map((e) => e.flag), oneLiner).toContain('outside-thesis');
      expect(fit.score).toBe(scoreCompany(frontier, NOW).score);
    }
    expect(scoreCompany(frontier, NOW).exceptions).toEqual([]);
  });
  it('applies to Frontier only', () => {
    expect(scoreCompany({ ...strong, oneLiner: 'Cybersecurity for hospitals.' }, NOW).exceptions).toEqual([]);
  });
});

describe('#1 sourcing keeps only YC companies listed as Active', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('drops Acquired, Inactive and Public YC companies', async () => {
    const companies = [
      { name: 'Liveco', batch: 'S26', oneLiner: 'Active.', slug: 'liveco', status: 'Active' },
      { name: 'Soldco', batch: 'S26', oneLiner: 'Acquired.', slug: 'soldco', status: 'Acquired' },
      { name: 'Deadco', batch: 'S26', oneLiner: 'Shut down.', slug: 'deadco', status: 'Inactive' },
      { name: 'Bigco', batch: 'S26', oneLiner: 'Listed.', slug: 'bigco', status: 'Public' },
      { name: 'Nostatus', batch: 'S26', oneLiner: 'No status.', slug: 'nostatus' },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ companies }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const { discoveryQuerySchema } = await import('../../shared/discovery');
    const out = await ycAdapter.run(discoveryQuerySchema.parse({ sources: ['yc'] }), { maxApiCalls: 5, maxResults: 50 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.leads.map((l) => l.companyName).sort()).toEqual(['Liveco', 'Nostatus']);
    expect(out.detail).toMatch(/3 acquired, inactive or public dropped/);
  });
});

describe('#1 the company status check', () => {
  beforeEach(() => {
    store.resetForTests();
    resetDbForTests();
    net.website = 'ok';
    net.yc = [];
  });
  const save = (over: Partial<ImportedCompany> = {}) => saveCompany({
    ...strong, website: 'https://strongco.com', imported: true, ...over,
  } as ImportedCompany, { origin: 'user-entered', source: 'local-csv' });
  const status = (id = 'co') => (getDb().prepare('SELECT review_status FROM companies WHERE id = ?').get(id) as { review_status: string | null }).review_status;

  it('decides from YC first, then a website that has failed for 3+ days', () => {
    const d = (ycStatus: string | null, websiteFailed: boolean, failingSince: string | null) =>
      decideVerdict({ ycStatus, websiteFailed, failingSince, now: NOW });
    expect(d('Acquired', false, null)).toBe('acquired');
    expect(d('Inactive', false, null)).toBe('inactive');
    expect(d('Public', false, null)).toBe('public');
    expect(d('Active', true, '2026-12-01T12:00:00Z')).toBe('website-failing');
    expect(d(null, true, '2026-11-28T12:00:00Z')).toBe('website-dead');
    expect(d(null, false, null)).toBe('active');
  });

  it('excludes a company YC lists as Acquired: disqualified, status Acquired / Inactive, never deleted', async () => {
    save();
    net.yc = [{ name: 'Strongco', status: 'Acquired' }];
    const r = await checkCompany('co', NOW);
    expect(r.verdict).toBe('acquired');
    expect(isQuarantined('co')).toBe(true);
    expect(status()).toBe('Acquired / Inactive');
    expect(excludedByStatusCheck()).toEqual([expect.objectContaining({ id: 'co', reason: expect.stringMatching(/YC directory lists this company as Acquired/) })]);
  });

  it('a website down once only starts the clock; down again 3+ days later excludes; back up restores', async () => {
    save();
    net.website = 'unreachable';
    expect((await checkCompany('co', new Date('2026-12-01T12:00:00Z'))).verdict).toBe('website-failing');
    expect(isQuarantined('co')).toBe(false);
    expect((await checkCompany('co', new Date('2026-12-05T12:00:00Z'))).verdict).toBe('website-dead');
    expect(isQuarantined('co')).toBe(true);
    net.website = 'ok';
    const back = await checkCompany('co', new Date('2026-12-08T12:00:00Z'));
    expect(back.restored).toBe(true);
    expect(isQuarantined('co')).toBe(false);
    expect(status()).toBe('Awaiting Review');
  });

  it('a site that loads but renders in the browser is not dead', async () => {
    save();
    net.website = 'thin';
    await checkCompany('co', new Date('2026-12-01T12:00:00Z'));
    expect((await checkCompany('co', new Date('2026-12-09T12:00:00Z'))).verdict).toBe('active');
  });

  it('a kept company is never excluded again automatically', async () => {
    save();
    net.yc = [{ name: 'Strongco', status: 'Acquired' }];
    await checkCompany('co', NOW);
    expect(keepCompany('co', 'Andrew')).toBe(true);
    expect(isQuarantined('co')).toBe(false);
    await checkCompany('co', new Date('2026-12-10T12:00:00Z'));
    expect(isQuarantined('co')).toBe(false);
  });

  it('leaves companies already Passed or Synced to HubSpot alone', async () => {
    save({ id: 'passed', name: 'Passedco' } as Partial<ImportedCompany>);
    save({ id: 'synced', name: 'Syncedco' } as Partial<ImportedCompany>);
    save({ id: 'open', name: 'Openco' } as Partial<ImportedCompany>);
    setCompanyMeta('passed', { reviewStatus: 'Passed' });
    setCompanyMeta('synced', { reviewStatus: 'Synced to HubSpot' });
    net.yc = [{ name: 'Passedco', status: 'Acquired' }, { name: 'Syncedco', status: 'Acquired' }, { name: 'Openco', status: 'Acquired' }];
    const s = await runStatusCheck('test');
    expect(s.checked).toBe(1);
    expect(s.excluded.map((x) => x.name)).toEqual(['Openco']);
    expect(isQuarantined('passed')).toBe(false);
    expect(status('synced')).toBe('Synced to HubSpot');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { parseYcProfile } from '../enrichment/ycProfile';
import { store } from '../lib/store';
import { resetDbForTests } from '../db/client';
import { clearPolitenessCacheForTests } from '../sourcing/politeness';
import { getCompany, saveCompany } from '../db/repos/companies';
import { runEnrichment } from '../services/enrichment';
import { PLACEHOLDER_FOUNDED_YEAR, type ImportedCompany } from '../services/imports';
import { PODIUM_LIVE_SHAPE, SCHEDULING_WIZARD, ycPageDataFixture } from './fixtures/ycProfiles';

/**
 * YC moved founders into embedded page data (found 2026-12-09: every live
 * profile parsed to 0 founders, and production had 0 founder LinkedIn
 * links saved across 244 founders). These pin the page-data reader and
 * that the old markup reader still works where page data is absent.
 */

const url = (slug: string) => `https://www.ycombinator.com/companies/${slug}`;

function page(pageFounders: Parameters<typeof ycPageDataFixture>[0]['pageFounders']) {
  return ycPageDataFixture({
    slug: 'acme', name: 'Acme', website: 'https://acme.example', batch: 'Summer 2026',
    location: 'Austin, TX', teamSize: 3, founded: 2026,
    description: 'Acme builds remote monitoring infrastructure for rural clinics across Texas.',
    founders: [], pageFounders,
  });
}

describe('YC profile: founders from embedded page data', () => {
  it('reads every active founder with title, bio and LinkedIn from the current page shape', () => {
    const p = parseYcProfile(PODIUM_LIVE_SHAPE, url('podium'))!;
    expect(p.founders).toEqual([
      { fullName: 'Eric Rea', role: 'Founder/CEO', bio: null, linkedInUrl: 'https://www.linkedin.com/in/ericrea' },
      {
        fullName: 'Dennis Steele', role: 'Founder',
        bio: "Co-founder of Podium. O'Brien & Sons <advisor>.",
        linkedInUrl: 'https://www.linkedin.com/in/steeledennis',
      },
    ]);
    // The rest of the page still parses as before.
    expect(p).toMatchObject({ name: 'Podium', website: 'https://podium.com', batch: 'Winter 2016', location: 'Lehi, UT', teamSize: 1000, foundedYear: 2014 });
  });

  it('skips former founders, non-founder staff and duplicates', () => {
    const p = parseYcProfile(page([
      { full_name: 'Jane Doe', title: 'Co-Founder & CEO', linkedin_url: 'https://www.linkedin.com/in/janedoe' },
      { full_name: 'Jane Doe', title: 'Co-Founder & CEO', linkedin_url: 'https://www.linkedin.com/in/janedoe' },
      { full_name: 'Old Partner', title: 'Co-Founder', is_active: false },
      { full_name: 'Sam Hire', title: 'Head of Sales' },
    ]), url('acme'))!;
    expect(p.founders.map((f) => f.fullName)).toEqual(['Jane Doe']);
  });

  it('records only person profiles — a company page, a legacy /pub/ link or a blank is left empty', () => {
    const p = parseYcProfile(page([
      { full_name: 'Ana Ruiz', title: 'Founder', linkedin_url: 'https://www.linkedin.com/company/acme' },
      { full_name: 'Ben Ode', title: 'Founder', linkedin_url: 'http://www.linkedin.com/pub/ben-ode/2b/35a/7b2' },
      { full_name: 'Cy Park', title: 'Founder', linkedin_url: '' },
      { full_name: 'Di Lee', title: 'Founder', linkedin_url: null },
    ]), url('acme'))!;
    expect(p.founders.map((f) => f.linkedInUrl)).toEqual([null, null, null, null]);
  });

  it('falls back to the markup reader when the page carries no usable page data', () => {
    expect(parseYcProfile(SCHEDULING_WIZARD, url('scheduling-wizard'))!.founders.map((f) => f.fullName))
      .toEqual(['Samuel Oberly', 'Zachary Dermody', 'Abdelrahman Hamimi']);
    const broken = SCHEDULING_WIZARD.replace('<body>', '<body><div data-page="{not json">');
    expect(parseYcProfile(broken, url('scheduling-wizard'))!.founders).toHaveLength(3);
  });
});

describe('research saves founder LinkedIn links from a current-shape YC page', () => {
  it('names the founders and records each LinkedIn profile on an Unknown-founder lead', async () => {
    clearPolitenessCacheForTests();
    store.resetForTests();
    resetDbForTests();

    saveCompany({
      id: 'podium-1', name: 'Podium', oneLiner: 'Messaging and payments for local businesses.',
      vertical: 'fow', subcategory: 'Workflow automation', stage: 'Unknown',
      city: 'Unknown', state: '??', foundedYear: PLACEHOLDER_FOUNDED_YEAR, teamSize: 1,
      website: 'https://podium.com',
      traction: { level: 0, note: 'Unknown — not yet researched' },
      founders: [{ name: 'Unknown founder', role: 'Unknown', background: 'Unknown — requires manual research' }],
      evidence: [{ claim: 'Listed in the Y Combinator public directory', source: 'Y Combinator', url: url('podium'), date: '2026-12-11', type: 'Database record' }],
      flags: [], imported: true,
    } as ImportedCompany, { origin: 'user-entered', source: 'local-csv', unknownFields: ['foundedYear', 'teamSize', 'city', 'state'] });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const u = String(input);
      if (u.includes('ycombinator.com/companies/podium')) {
        return { ok: true, status: 200, text: async () => PODIUM_LIVE_SHAPE, headers: new Headers() } as unknown as Response;
      }
      return { ok: false, status: 404, text: async () => 'not found', headers: new Headers() } as unknown as Response;
    }));
    try {
      await runEnrichment({ apply: true, companyIds: ['podium-1'], initiatedBy: 'test', maxRequests: 40 });
    } finally {
      vi.unstubAllGlobals();
    }

    const byName = Object.fromEntries(getCompany('podium-1')!.founders.map((f) => [f.name, f.linkedin]));
    expect(byName).toEqual({
      'Eric Rea': 'https://www.linkedin.com/in/ericrea',
      'Dennis Steele': 'https://www.linkedin.com/in/steeledennis',
    });
  });
});

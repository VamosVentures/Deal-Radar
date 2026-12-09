import { describe, expect, it } from 'vitest';
import { scoreCompany } from '../../src/lib/scoring';
import type { Company } from '../../src/types';
import { classifyLocation } from '../../shared/geography';
import { excludedSectorIn } from '../../shared/excludedSectors';
import { discoveryCandidateSchema, discoveryQuerySchema, type DiscoveryCandidate } from '../../shared/discovery';
import { evaluateThesisEligibility } from '../sourcing/thesisFilter';
import { strategyCoverage, queryTermsFor } from '../sourcing/verticalQueries';

/**
 * Fit Score v4.2 and the sourcing rules that go with it (Andrew,
 * 2026-12-01), calibrated against the team's own HubSpot decisions:
 * stage points, a stated solo founder, a Delaware-only location, LatAm
 * eligible / other non-US not, and five excluded sectors — rejected by
 * automatic sourcing, flagged (never removed) on companies already in the
 * Radar and on reviewer imports.
 */

const base: Company = {
  id: 'co', name: 'Fixture Co', oneLiner: 'Workflow software for hospital billing teams.',
  vertical: 'health', subcategory: 'Personalized care (AI / tech-enabled)', stage: 'Seed',
  city: 'Austin', state: 'TX', foundedYear: 2024, teamSize: 6,
  traction: { level: 5, note: 'Two paid pilots.' },
  founders: [
    { name: 'A. Founder', role: 'CEO', background: 'Former product lead.' },
    { name: 'B. Founder', role: 'CTO', background: 'Engineer.' },
  ],
  evidence: [{ claim: 'Pilot announced.', source: 'News', url: 'https://example.com/a', date: '2026-11-01', type: 'News' }],
  flags: [],
};
const comp = (c: Company, key: string) => scoreCompany(c, new Date('2026-12-01')).components.find((x) => x.key === key)!;
const flags = (c: Company) => scoreCompany(c, new Date('2026-12-01')).exceptions.map((e) => e.flag);

describe('stage points follow how often the team moves a stage forward', () => {
  it('Series A 11, Pre-launch 6, Stealth 5; Seed and Pre-seed unchanged', () => {
    expect(comp({ ...base, stage: 'Series A' }, 'stage').points).toBe(11);
    expect(comp({ ...base, stage: 'Pre-launch' }, 'stage').points).toBe(6);
    expect(comp({ ...base, stage: 'Stealth' }, 'stage').points).toBe(5);
    expect(comp({ ...base, stage: 'Seed' }, 'stage').points).toBe(15);
    expect(comp({ ...base, stage: 'Pre-seed' }, 'stage').points).toBe(12);
  });
});

describe('a solo founder scores 0 only when the record says so', () => {
  const solo = { ...base, founders: [base.founders[0]] };
  it('team size 1 is NOT proof — importers write 1 when the size is unknown', () => {
    expect(comp({ ...solo, teamSize: 1 }, 'founder').points).toBe(3); // count point kept
  });
  it('described as the sole founder → no count points', () => {
    expect(comp({ ...solo, founders: [{ ...base.founders[0], role: 'Sole founder & CEO' }] }, 'founder').points).toBe(2);
  });
  it('one founder on record but nothing says solo → keeps the 1 point (may be a partial list)', () => {
    expect(comp(solo, 'founder').points).toBe(3);
    expect(comp(solo, 'founder').rationale).toMatch(/may not be the whole team/);
  });
});

describe('geography', () => {
  it('Delaware scores 0 — usually a registered-agent address', () => {
    const g = comp({ ...base, state: 'DE', city: 'Wilmington' }, 'geo');
    expect(g).toMatchObject({ points: 0, assessable: true });
    expect(g.rationale).toMatch(/registered-agent/);
  });
  it('a LatAm location scores 4, like a non-preferred US state, with no flag', () => {
    for (const city of ['São Paulo, Brazil', 'Mexico City', 'Bogota, Colombia']) {
      const c = { ...base, state: '??', city };
      expect(comp(c, 'geo'), city).toMatchObject({ points: 4, assessable: true });
      expect(flags(c), city).not.toContain('outside-geography');
    }
  });
  it('another country scores 0 and is flagged, not removed', () => {
    const c = { ...base, state: '??', city: 'London, United Kingdom' };
    expect(comp(c, 'geo')).toMatchObject({ points: 0, assessable: true });
    expect(flags(c)).toContain('outside-geography');
  });
  it('a place that names no country and is not a known foreign city stays unknown — never guessed', () => {
    for (const city of ['Unknown', 'Remote', 'Melbourne', 'Dublin', 'Cambridge']) {
      const c = { ...base, state: '??', city };
      expect(comp(c, 'geo'), city).toMatchObject({ points: 2, assessable: false });
      expect(flags(c), city).not.toContain('outside-geography');
    }
  });
  it('a known foreign city with no country recorded is outside the US (production: "London", "Seoul")', () => {
    for (const city of ['London', 'Seoul', 'Sydney NSW', 'Tel Aviv-Yafo', 'Barcelona']) {
      const c = { ...base, state: '??', city };
      expect(comp(c, 'geo').points, city).toBe(0);
      expect(flags(c), city).toContain('outside-geography');
    }
  });
  it('a non-US code in the state field is read as that country (production: "UK", "ON")', () => {
    expect(flags({ ...base, city: 'Nottingham', state: 'UK' })).toContain('outside-geography');
    expect(flags({ ...base, city: 'Ottawa', state: 'ON' })).toContain('outside-geography');
    expect(comp({ ...base, city: 'Ottawa', state: 'ON' }, 'geo').points).toBe(0);
  });
  it('a foreign city filed under a wrong US state counts as foreign; a real US twin stays US (2026-12-09)', () => {
    // Production: "Sydney NSW" / VA, "Bengaluru" / CA, "Delhi" / TX.
    const wrongState = { ...base, city: 'London', state: 'FL' };
    expect(comp(wrongState, 'geo').points).toBe(0);
    expect(flags(wrongState)).toContain('outside-geography');
    const twin = { ...base, city: 'Vancouver', state: 'WA' };
    expect(comp(twin, 'geo').points).toBe(4);
    expect(flags(twin)).not.toContain('outside-geography');
  });
  it('a company whose own market is Latin America scores as LatAm wherever it is (production: RUUF, Santiago)', () => {
    const c = { ...base, city: 'Santiago', state: '??', oneLiner: 'Managed marketplace for solar in Latam.' };
    expect(comp(c, 'geo')).toMatchObject({ points: 4, assessable: true });
    expect(flags(c)).not.toContain('outside-geography');
  });
  it('preferred and other US states are unchanged', () => {
    expect(comp({ ...base, state: 'CA' }, 'geo').points).toBe(10);
    expect(comp({ ...base, state: 'FL' }, 'geo').points).toBe(4);
  });
});

describe('excluded sectors are flagged on companies in the Radar', () => {
  it('an EdTech company gets thesis 0 and an "Excluded sector" flag', () => {
    const c = { ...base, oneLiner: 'An edtech platform helping K-12 teachers grade faster.' };
    expect(comp(c, 'thesis')).toMatchObject({ points: 0, assessable: true });
    expect(flags(c)).toContain('excluded-sector');
    expect(scoreCompany(c).score).toBeLessThan(scoreCompany(base).score);
  });
  it('flags each of the five sectors', () => {
    expect(excludedSectorIn('A proptech marketplace for landlords')?.sector).toBe('PropTech');
    expect(excludedSectorIn('Online tutoring for high schoolers')?.sector).toBe('EdTech');
    expect(excludedSectorIn('A DTC skincare brand')?.sector).toBe('CPG');
    expect(excludedSectorIn('A digital media company covering sports')?.sector).toBe('Media');
    expect(excludedSectorIn('A travel booking app for groups')?.sector).toBe('Travel');
  });
  it('does not flag a company that merely SERVES a CPG or media business', () => {
    expect(excludedSectorIn('Carbon accounting for CPG brands')).toBeNull();
    expect(excludedSectorIn('An ERP that empowers emerging CPG brands')).toBeNull();
    expect(excludedSectorIn('Rights management software for media companies')).toBeNull();
  });
  it('does not flag thesis companies that only share a word', () => {
    for (const text of [
      'Payments for the creator economy', // Creator & microbusiness enablement is Future of Work
      'Social media scheduling for clinics',
      'Travel nurse staffing for rural hospitals',
      'Workforce training simulations for frontline workers',
      'An AI-powered learning management system for field service teams, with AI course generation',
      'Medical imaging segmentation',
    ]) expect(excludedSectorIn(text), text).toBeNull();
  });
});

describe('automatic sourcing rejects them before they reach the Radar', () => {
  const candidate = (over: Partial<DiscoveryCandidate> = {}) => discoveryCandidateSchema.parse({
    id: 'c', runId: 'r', discoveredAt: '2026-12-01T00:00:00.000Z', sourceId: 'yc', simulated: false,
    companyName: 'Testco', pitch: 'Workflow software for hospital billing teams.', confidence: 0.7,
    evidence: [{ claim: 'Listed in the public YC directory.', source: 'Y Combinator', url: 'https://www.ycombinator.com/companies/testco', dateAccessed: '2026-12-01' }],
    ...over,
  });
  const q = (over = {}) => discoveryQuerySchema.parse({ sources: ['yc'], ...over });
  const codes = (c: DiscoveryCandidate, query = q()) => evaluateThesisEligibility(c, query).rejections.map((r) => r.code);

  it('rejects an excluded sector, quoting what it read', () => {
    const v = evaluateThesisEligibility(candidate({ pitch: 'A travel booking app for groups.' }), q());
    expect(v.eligible).toBe(false);
    expect(v.rejections.find((r) => r.code === 'excluded-sector')?.evidence).toBe('travel booking');
  });
  it('rejects a non-US, non-LatAm location', () => {
    expect(codes(candidate({ hqCity: 'London, United Kingdom' }))).toContain('outside-geography');
  });
  it('keeps a LatAm company, even on a preferred-states run', () => {
    expect(codes(candidate({ hqCity: 'São Paulo, Brazil' }), q({ geography: 'Preferred states' }))).toEqual([]);
  });
  it('keeps a company abroad whose own market is Latin America', () => {
    expect(codes(candidate({ hqCity: 'Madrid, Spain', pitch: 'Payroll software for SMBs across Latin America.' }))).toEqual([]);
  });
  it('rejects a known foreign city even with no country named', () => {
    expect(codes(candidate({ hqCity: 'Toronto' }))).toContain('outside-geography');
  });
  it('never rejects an unknown location', () => {
    expect(codes(candidate({ hqCity: 'Melbourne' }))).toEqual([]);
  });
});

describe('location classification', () => {
  it('reads the country from the end of a location', () => {
    expect(classifyLocation('São Paulo, SP, Brazil')?.region).toBe('latam');
    expect(classifyLocation('Mexico City, CDMX, Mexico')?.region).toBe('latam');
    expect(classifyLocation('Bengaluru, KA, India')?.region).toBe('other');
    expect(classifyLocation('Austin, TX, USA')?.region).toBe('us');
    expect(classifyLocation('San Juan, Puerto Rico')).toBeNull(); // a US territory, not LatAm
    expect(classifyLocation('Remote')).toBeNull();
  });
});

describe('search terms', () => {
  it('no longer searches FDA/device, compliance/fraud, or carbon/recycling terms', () => {
    const all = strategyCoverage().flatMap(({ vertical, sources }) => sources.flatMap((s) => queryTermsFor(vertical, s)));
    // "decarbonization" terms are energy-transition searches and stay.
    for (const t of all) expect(t, t).not.toMatch(/\bFDA\b|point of care|compliance|fraud|recycl|\bcarbon\b/i);
    expect(queryTermsFor('health', 'yc')).toEqual(expect.arrayContaining(['healthcare workforce platform', 'healthcare payments infrastructure']));
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { resetDbForTests } from '../db/client';
import { listCompanies, saveCompany } from '../db/repos/companies';
import { createBatch, getBatch, recordBatchOutsideUsLatAm } from '../db/repos/emailIntake';
import { approveEmailIntakeCandidate, listEmailIntakeCandidates, submitEmailIntakeBatch, updateEmailIntakeCandidate } from '../services/emailIntake';
import { importCompaniesCsv, type ImportedCompany } from '../services/imports';
import { isQuarantined, quarantine } from '../services/issuerQualification';
import {
  excludedByGeography, GEOGRAPHY_REASON_PREFIX, keepCompanyDespiteGeography, keptByGeography, sweepGeography,
} from '../services/geographyGate';
import { evaluateThesisEligibility } from '../sourcing/thesisFilter';
import { classifyLocation, classifyRecordedLocation, outsideUsLatAm } from '../../shared/geography';
import { discoveryCandidateSchema, discoveryQuerySchema, type DiscoveryCandidate } from '../../shared/discovery';
import { getDb } from '../db/client';

/**
 * Andrew, 2026-12-09: companies outside the US and Latin America are
 * BLOCKED — never added from sourcing, email or a spreadsheet — and one
 * research later places abroad is disqualified. LatAm is eligible; an
 * unknown location is let in.
 */

beforeEach(() => {
  store.resetForTests();
  resetDbForTests();
});

function company(id: string, over: Partial<ImportedCompany> = {}): ImportedCompany {
  return {
    id, name: `Geo Test ${id}`, oneLiner: 'Workflow software for hospital billing teams.', vertical: 'health',
    subcategory: 'Care', stage: 'Seed', city: 'Austin', state: 'TX', foundedYear: 2024, teamSize: 3,
    traction: { level: 5, note: 'Fixture traction note' },
    founders: [{ name: 'Founder One', role: 'CEO', background: 'Fixture background' }],
    evidence: [{ claim: 'Fixture claim', source: 'Fixture', url: `https://example.com/${id}`, date: '2026-01-01', type: 'News' }],
    flags: [], imported: true,
    ...over,
  };
}

describe('location rule', () => {
  it('reads a spaced dash as a separator and knows more cities (production misses)', () => {
    expect(classifyLocation('Dubai - United Arab Emirates')?.region).toBe('other');
    for (const city of ['Dakar', 'Rotherham', 'Brno', 'Bremen']) expect(classifyLocation(city)?.region, city).toBe('other');
    // Still unknown on purpose: real US startup towns share these names.
    for (const city of ['Oxford', 'Waterloo', 'Melbourne']) expect(classifyLocation(city), city).toBeNull();
  });

  it('a foreign city beats a wrongly entered US state, unless it is a real US twin in that state', () => {
    expect(classifyRecordedLocation('Sydney NSW', 'VA')?.region).toBe('other');
    expect(classifyRecordedLocation('Bengaluru', 'CA')?.region).toBe('other');
    expect(classifyRecordedLocation('Delhi', 'TX')?.region).toBe('other');
    expect(classifyRecordedLocation('Vancouver', 'WA')?.region).toBe('us');
    expect(classifyRecordedLocation('London', 'KY')?.region).toBe('us');
    expect(classifyRecordedLocation('Austin', 'TX')?.region).toBe('us');
  });

  it('blocks only a known non-US, non-LatAm location', () => {
    expect(outsideUsLatAm('London', '??', 'Acme')?.place).toBe('London');
    expect(outsideUsLatAm('Bogotá', '??', 'Mono')).toBeNull(); // LatAm is eligible
    expect(outsideUsLatAm('Madrid', '??', 'Payments rails for Latin America')).toBeNull(); // LatAm-focused
    expect(outsideUsLatAm('Unknown', '??', 'Acme')).toBeNull(); // unknown is let in
    expect(outsideUsLatAm(null, null, 'Acme')).toBeNull();
    expect(outsideUsLatAm('Austin', 'TX', 'Acme')).toBeNull();
  });
});

describe('sourcing', () => {
  function candidate(over: Partial<DiscoveryCandidate> = {}): DiscoveryCandidate {
    return discoveryCandidateSchema.parse({
      id: 'cand-1', runId: 'run-1', discoveredAt: '2026-08-01T00:00:00.000Z', sourceId: 'yc', simulated: false,
      companyName: 'Testco', pitch: 'Workflow software for hospital billing teams.', confidence: 0.7,
      evidence: [{ claim: 'Listed in the public YC directory.', source: 'Y Combinator', url: 'https://www.ycombinator.com/companies/testco', dateAccessed: '2026-08-01' }],
      ...over,
    });
  }
  const q = discoveryQuerySchema.parse({ sources: ['yc'] });

  it('rejects a foreign city even when the source gave it a US state', () => {
    const v = evaluateThesisEligibility(candidate({ hqCity: 'Sydney NSW', hqState: 'VA' }), q);
    expect(v.rejections.map((r) => r.code)).toContain('outside-geography');
  });

  it('lets LatAm and unknown locations through', () => {
    for (const hqCity of ['Bogotá', 'Unknown']) {
      expect(evaluateThesisEligibility(candidate({ hqCity }), q).rejections.map((r) => r.code), hqCity).not.toContain('outside-geography');
    }
  });
});

describe('email and spreadsheet intake', () => {
  const reply = (cands: Record<string, unknown>[]) => JSON.stringify({ candidates: cands });
  const US = { name: 'Austin Co', oneLiner: 'Billing software for clinics.', vertical: 'health', city: 'Austin', state: 'TX' };
  const UK = { name: 'London Co', oneLiner: 'Billing software for clinics.', vertical: 'health', city: 'London', state: 'UK' };
  const LATAM = { name: 'Bogota Co', oneLiner: 'Billing software for clinics.', vertical: 'health', city: 'Bogotá' };

  it('drops a non-US company when the email is read, and names it', () => {
    const res = submitEmailIntakeBatch({ reply: reply([US, UK, LATAM]), submittedBy: 'tester' });
    expect(res.candidates.map((c) => c.extracted.name).sort()).toEqual(['Austin Co', 'Bogota Co']);
    expect(res.outsideUsLatAm).toEqual([{ name: 'London Co', place: 'United Kingdom' }]);
    expect(listEmailIntakeCandidates().map((c) => c.extracted.name)).not.toContain('London Co');
  });

  it('refuses to approve a card edited to a non-US location', () => {
    const res = submitEmailIntakeBatch({ reply: reply([{ ...US, vertical: 'health' }]), submittedBy: 'tester' });
    const { id, extracted } = res.candidates[0];
    const evidence = [{ ...(extracted.evidence as Record<string, unknown>[])[0], url: 'Forwarded by Tester; 12/09/2026' }];
    expect(updateEmailIntakeCandidate(id, { evidence }).ok).toBe(true);
    expect(approveEmailIntakeCandidate(id, 'tester').ok).toBe(true); // sanity: approvable while in Austin…
    expect(listCompanies()).toHaveLength(1);
    resetDbForTests();
    const again = submitEmailIntakeBatch({ reply: reply([{ ...US, vertical: 'health' }]), submittedBy: 'tester' }).candidates[0];
    expect(updateEmailIntakeCandidate(again.id, { evidence, city: 'Paris', state: '' }).ok).toBe(true); // …then edited to Paris
    const approved = approveEmailIntakeCandidate(again.id, 'tester');
    expect(approved.ok).toBe(false);
    if (!approved.ok) {
      expect(approved.status).toBe(409);
      expect(approved.error).toMatch(/outside the US and Latin America/);
    }
    expect(listCompanies()).toHaveLength(0);
  });

  it('records a spreadsheet batch\'s dropped companies on its summary', () => {
    createBatch('b1', 'tester', { source: 'file', fileName: 'deals.xlsx', status: 'running', chunksTotal: 2, summary: { rowCount: 3 } });
    recordBatchOutsideUsLatAm('b1', [{ name: 'A', place: 'London' }]);
    recordBatchOutsideUsLatAm('b1', [{ name: 'B', place: 'India' }]);
    expect(getBatch('b1')?.summary).toMatchObject({ rowCount: 3, outsideUsLatAm: [{ name: 'A', place: 'London' }, { name: 'B', place: 'India' }] });
  });

  it('the strict CSV upload skips non-US rows with the reason', () => {
    const header = 'name,oneLiner,vertical,subcategory,stage,city,state,foundedYear,teamSize,tractionLevel,tractionNote,founderName,founderRole,founderBackground,evidenceClaim,evidenceSource,evidenceUrl,evidenceDate,evidenceType,website,accelerator,raising,lastFundingDate';
    const row = (name: string, city: string, state: string) => [
      name, 'Billing software for clinics.', 'health', 'Care', 'Seed', city, state, '2024', '3', '0', 'None', 'Jane Doe', 'CEO', 'Background',
      'Claim', 'Source', `https://example.com/${name.replace(/\s/g, '')}`, '2026-01-01', 'News', '', '', '', '',
    ].join(',');
    const report = importCompaniesCsv([header, row('Austin Co', 'Austin', 'TX'), row('Delhi Co', 'Delhi', 'TX')].join('\n'));
    expect(report.imported).toBe(1);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0].issues[0]).toMatch(/Delhi Co is located in Delhi, outside the US and Latin America/);
    expect(listCompanies().map((c) => c.name)).toEqual(['Austin Co']);
  });
});

describe('companies already in the Radar (and after research)', () => {
  const save = (c: ImportedCompany) => saveCompany(c, { origin: 'user-entered', source: 'test' });

  it('disqualifies a non-US company, leaves US, LatAm and unknown ones alone', () => {
    save(company('uk', { city: 'London', state: '??' }));
    save(company('us', { city: 'Austin', state: 'TX' }));
    save(company('co', { city: 'Bogotá', state: '??' }));
    save(company('unk', { city: 'Unknown', state: '??' }));
    const res = sweepGeography();
    expect(res.disqualified).toEqual([{ id: 'uk', name: 'Geo Test uk', place: 'London' }]);
    expect(isQuarantined('uk')).toBe(true);
    for (const id of ['us', 'co', 'unk']) expect(isQuarantined(id), id).toBe(false);
    expect(excludedByGeography()[0]).toMatchObject({ id: 'uk', reason: `${GEOGRAPHY_REASON_PREFIX} London` });
    // Idempotent.
    expect(sweepGeography().disqualified).toEqual([]);
  });

  it('restores its own disqualification when the location is corrected, and never lifts another one', () => {
    save(company('uk', { city: 'London', state: '??' }));
    save(company('other', { city: 'Paris', state: '??' }));
    quarantine('other', 'Acquired or inactive — YC lists it as Acquired.');
    sweepGeography();
    getDb().prepare("UPDATE companies SET city = 'Austin', state = 'TX' WHERE id IN ('uk', 'other')").run();
    const res = sweepGeography();
    expect(res.restored.map((r) => r.id)).toEqual(['uk']);
    expect(isQuarantined('uk')).toBe(false);
    expect(isQuarantined('other')).toBe(true); // not this gate's to lift
  });

  it('a kept company is restored and never disqualified for its location again', () => {
    save(company('van', { city: 'Vancouver', state: '??' }));
    sweepGeography();
    expect(isQuarantined('van')).toBe(true);
    expect(keepCompanyDespiteGeography('van', 'Andrew')).toBe(true);
    expect(isQuarantined('van')).toBe(false);
    expect(sweepGeography().disqualified).toEqual([]);
    expect(isQuarantined('van')).toBe(false);
    expect(keptByGeography()).toEqual([expect.objectContaining({ id: 'van', by: 'Andrew' })]);
    expect(keepCompanyDespiteGeography('nope', 'Andrew')).toBe(false);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { getDb } from '../db/client';
import { saveCompany, companyMetaView } from '../db/repos/companies';
import type { ImportedCompany } from '../services/imports';

/**
 * The All Deals "Source" column reads intakeSource / discoveryRunType from
 * the company meta map, to say how each company got into Deal Radar.
 */

beforeEach(() => {
  store.resetForTests();
});

function fixtureCompany(id: string): ImportedCompany {
  return {
    id, name: `Source Test ${id}`, oneLiner: 'Fixture pitch text', vertical: 'health',
    subcategory: 'Care', stage: 'Seed', city: 'Austin', state: 'TX', foundedYear: 2024, teamSize: 3,
    traction: { level: 5, note: 'Fixture traction note' },
    founders: [{ name: 'Founder One', role: 'CEO', background: 'Fixture background' }],
    evidence: [{ claim: 'Fixture claim', source: 'Fixture', url: `https://example.com/${id}`, date: '2026-01-01', type: 'News' }],
    flags: [], imported: true,
  };
}

function insertRun(id: string, runType: string): void {
  getDb().prepare(`INSERT INTO source_runs (id, at, run_type, mode, query, discovered, updated_existing, duplicates_skipped,
      rejected_by_validation, imported, errors, api_calls, model_calls, estimated_tokens, estimated_cost_usd, duration_ms, status, initiated_by)
    VALUES (?, '2026-12-01T00:00:00Z', ?, 'live', '{}', 1, 0, 0, 0, 1, '[]', 1, 0, 0, 0, 10, 'Completed', 'scheduler')`).run(id, runType);
}

describe('companyMetaView — how a company got into Deal Radar', () => {
  it('reports the intake path for email and spreadsheet imports', () => {
    saveCompany(fixtureCompany('src-email'), { origin: 'user-entered', source: 'email-intake', intakeSource: 'email-intake' });
    saveCompany(fixtureCompany('src-csv'), { origin: 'user-entered', source: 'local-csv', intakeSource: 'local-csv' });
    const meta = companyMetaView();
    expect(meta['src-email'].intakeSource).toBe('email-intake');
    expect(meta['src-csv'].intakeSource).toBe('local-csv');
    expect(meta['src-email'].discoveryRunType).toBeUndefined();
  });

  it('reports the type of the sourcing run that created a company', () => {
    insertRun('run-sched', 'scheduled-weekly');
    insertRun('run-manual', 'manual');
    saveCompany(fixtureCompany('src-sched'), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-sched' });
    saveCompany(fixtureCompany('src-manual'), { origin: 'extracted', source: 'discovery:sec', discoverySource: 'sec', discoveryRunId: 'run-manual' });
    saveCompany(fixtureCompany('src-legacy'), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    const meta = companyMetaView();
    expect(meta['src-sched']).toMatchObject({ discoverySource: 'yc', discoveryRunType: 'scheduled-weekly' });
    expect(meta['src-manual']).toMatchObject({ discoverySource: 'sec', discoveryRunType: 'manual' });
    // Sourced before runs were linked to companies: source known, run type not.
    expect(meta['src-legacy'].discoverySource).toBe('yc');
    expect(meta['src-legacy'].discoveryRunType).toBeUndefined();
    expect(meta['src-legacy'].intakeSource).toBeUndefined();
  });
});

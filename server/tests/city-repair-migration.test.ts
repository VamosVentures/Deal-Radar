import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { getDb } from '../db/client';
import { runMigrations } from '../db/migrations';
import { applyFieldUpdate, getCompany, saveCompany } from '../db/repos/companies';
import type { ImportedCompany } from '../services/imports';

/**
 * Migration 31 repairs cities that the website postal-address pattern
 * stored with footer text in front ("Careers Contact Austin").
 */

beforeEach(() => {
  store.resetForTests();
});

function fixtureCompany(id: string, city: string): ImportedCompany {
  return {
    id, name: `City Repair ${id}`, oneLiner: 'Fixture pitch text', vertical: 'sustainability',
    subcategory: 'Energy', stage: 'Seed', city, state: 'TX', foundedYear: 2024, teamSize: 3,
    traction: { level: 5, note: 'Fixture traction note' },
    founders: [{ name: 'Founder One', role: 'CEO', background: 'Fixture background' }],
    evidence: [{ claim: 'Fixture claim', source: 'Fixture', url: `https://example.com/${id}`, date: '2026-01-01', type: 'News' }],
    flags: [], imported: true,
  };
}

/** Re-run migration 31 against data seeded after the test DB was migrated. */
function rerunMigration31(): void {
  getDb().prepare('DELETE FROM migrations WHERE version = 31').run();
  runMigrations(getDb());
}

describe('migration 31 — footer text in a stored city', () => {
  it('cleans a city read from website text', () => {
    saveCompany(fixtureCompany('repair-junk', 'Unknown'), { origin: 'extracted', source: 'test' });
    applyFieldUpdate('repair-junk', 'city', 'Careers Contact Austin', 'extracted', '"Careers Contact Austin, TX 78701"');
    expect(getCompany('repair-junk')?.city).toBe('Careers Contact Austin');

    rerunMigration31();

    expect(getCompany('repair-junk')?.city).toBe('Austin');
    const prov = getDb().prepare("SELECT origin, source FROM field_provenance WHERE company_id = 'repair-junk' AND field = 'city'").get() as { origin: string; source: string };
    expect(prov.origin).toBe('extracted');
    expect(prov.source).toContain('was "Careers Contact Austin"');
  });

  it('leaves real city names and anything a person entered alone', () => {
    saveCompany(fixtureCompany('repair-real', 'Salt Lake City'), { origin: 'extracted', source: 'test' });
    saveCompany(fixtureCompany('repair-saint', 'St. Louis'), { origin: 'extracted', source: 'test' });
    saveCompany(fixtureCompany('repair-human', 'Contact Austin'), { origin: 'user-entered', source: 'test' });

    rerunMigration31();

    expect(getCompany('repair-real')?.city).toBe('Salt Lake City');
    expect(getCompany('repair-saint')?.city).toBe('St. Louis');
    expect(getCompany('repair-human')?.city).toBe('Contact Austin');
  });
});

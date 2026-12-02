import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoveryQuerySchema, type DiscoveryQuery } from '../../shared/discovery';
import { runEachTerm, runSource, termsForRun } from '../sourcing/index';
import { queryTermsFor } from '../sourcing/verticalQueries';
import type { AdapterOutcome } from '../sourcing/types';

/**
 * Until 2026-12-01, YC, arXiv, SBIR and GitHub searched with only the
 * FIRST term of each vertical's list — every weekly run sent the same
 * phrase, and edits to any other term never reached sourcing. They now
 * search with every term.
 */

const q = (over: Partial<DiscoveryQuery> = {}) => discoveryQuerySchema.parse({ sources: ['yc'], vertical: 'frontier', ...over });
const lead = (companyName: string) => ({
  sourceId: 'yc', sourceName: 'YC', sourceType: 'directory', sourceUrl: `https://example.com/${encodeURIComponent(companyName)}`,
  companyName, evidenceText: 'x', retrievedAt: '2026-12-01', discoveredAt: '2026-12-01T00:00:00Z', confidence: 0.7,
}) as unknown as Extract<AdapterOutcome, { ok: true }>['leads'][number];

describe('which terms a run searches', () => {
  it('every term of the vertical list for YC, arXiv, grants and GitHub', () => {
    expect(termsForRun('yc', q())).toEqual(queryTermsFor('frontier', 'yc'));
    expect(termsForRun('yc', q()).length).toBeGreaterThan(1);
    expect(termsForRun('research', q()).length).toBeGreaterThan(1);
  });
  it("a person's own terms win, all of them", () => {
    expect(termsForRun('yc', q({ terms: ['robot arms', 'drone inspection', 'robot arms'] }))).toEqual(['robot arms', 'drone inspection']);
  });
  it('news feeds and SEC take no terms', () => {
    expect(termsForRun('funding-news', q())).toEqual([]);
    expect(termsForRun('sec', q())).toEqual([]);
  });
});

describe('running once per term', () => {
  it('merges, removes duplicates, and interleaves so every term is represented', async () => {
    const results: Record<string, string[]> = { a: ['A1', 'Shared', 'A3'], b: ['B1', 'Shared'], c: ['C1'] };
    const calls: string[] = [];
    const out = await runEachTerm(['a', 'b', 'c'], q(), 20, async (query) => {
      calls.push(query.terms[0]);
      return { ok: true, apiCalls: 1, detail: '', leads: results[query.terms[0]].map(lead) };
    });
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.leads.map((l) => l.companyName)).toEqual(['A1', 'B1', 'C1', 'Shared', 'A3']);
    expect(out.apiCalls).toBe(3);
    expect(out.detail).toMatch(/5 unique lead\(s\) across 3 of 3 search terms/);
    expect(out.detail).toMatch(/1 found by more than one term/);
  });

  it('shares the request budget evenly and stops when it runs out', async () => {
    const shares: number[] = [];
    await runEachTerm(['a', 'b', 'c', 'd'], q(), 8, async (_query, maxApiCalls) => {
      shares.push(maxApiCalls);
      return { ok: true, apiCalls: maxApiCalls, detail: '', leads: [] };
    });
    expect(shares).toEqual([2, 2, 2, 2]);
    const few: number[] = [];
    await runEachTerm(['a', 'b', 'c'], q(), 2, async (_query, maxApiCalls) => {
      few.push(maxApiCalls);
      return { ok: true, apiCalls: 1, detail: '', leads: [] };
    });
    expect(few).toHaveLength(2);
  });

  it('one failed term does not lose the others', async () => {
    const out = await runEachTerm(['a', 'b'], q(), 10, async (query) => (query.terms[0] === 'a'
      ? { ok: false, failure: 'timeout', apiCalls: 1, detail: 'slow' }
      : { ok: true, apiCalls: 1, detail: '', leads: [lead('B1')] }));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.detail).toMatch(/"a": failed \(timeout\)/);
  });

  it('a rate limit stops the loop instead of repeating it; all-failed reports the failure', async () => {
    let n = 0;
    const out = await runEachTerm(['a', 'b', 'c'], q(), 10, async () => {
      n += 1;
      return { ok: false, failure: 'rate-limited', apiCalls: 1, detail: '429' };
    });
    expect(n).toBe(1);
    expect(out).toMatchObject({ ok: false, failure: 'rate-limited' });
  });
});

describe('the YC source end to end', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('queries YC once per Frontier term and returns the merged companies', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const term = new URL(url).searchParams.get('q') ?? '';
      asked.push(term);
      const companies = [{ name: `Co for ${term}`, batch: 'S26', oneLiner: 'Robots.', slug: term.replace(/\W+/g, '-'), status: 'Active' }];
      return new Response(JSON.stringify({ companies }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const res = await runSource('yc', q(), 20);
    expect(asked).toEqual(queryTermsFor('frontier', 'yc'));
    expect(res.candidates).toHaveLength(asked.length);
    expect(res.apiCalls).toBe(asked.length);
  });
});

describe('a blocked source', () => {
  it('is asked once, not once per term', async () => {
    let n = 0;
    const out = await runEachTerm(['a', 'b', 'c'], q(), 10, async () => {
      n += 1;
      return { ok: false, failure: 'http-error', apiCalls: 1, detail: 'SBIR/STTR awards API: api.www.sbir.gov denied access (HTTP 403).' };
    });
    expect(n).toBe(1);
    expect(out.ok).toBe(false);
  });
});

describe('fair share of a run between its sources', () => {
  const today = new Date().toISOString().slice(0, 10);
  const rawCand = (companyName: string, source: string) => ({
    companyName, confidence: 0.7,
    evidence: [{ claim: `Listing for ${companyName}.`, source, url: `https://example.com/${encodeURIComponent(companyName)}`, dateAccessed: today, verificationStatus: 'Not verified', assertionType: 'fact', confidence: 0.7, notes: '' }],
  });
  async function run(perSource: Record<string, number>) {
    const { store } = await import('../lib/store');
    const { resetDbForTests } = await import('../db/client');
    const { __setSourceRunnerForTests } = await import('../services/sources');
    const { runDiscovery } = await import('../services/discovery');
    store.resetForTests();
    resetDbForTests();
    __setSourceRunnerForTests(async (sourceId) => ({
      sourceId, mode: 'live', apiCalls: 1, detail: 'fixture',
      candidates: Array.from({ length: perSource[sourceId] ?? 0 }, (_, i) => rawCand(`${sourceId} company ${i + 1}`, sourceId)),
    }) as never);
    try {
      return await runDiscovery({ sources: ['yc', 'github', 'funding-news'], maxResults: 20, maxApiCalls: 28, enforceThesisFilter: false }, 'tester');
    } finally {
      __setSourceRunnerForTests(null);
    }
  }
  const found = (r: Awaited<ReturnType<typeof run>>) => Object.fromEntries(r.sourceResults.map((s) => [s.sourceId, s.found]));

  it('YC no longer takes every slot: each source gets its share', async () => {
    const r = await run({ yc: 60, github: 10, 'funding-news': 10 });
    expect(found(r)).toEqual({ yc: 7, github: 7, 'funding-news': 6 });
  });

  it('slots a source cannot fill go back to sources that had more', async () => {
    const r = await run({ yc: 60, github: 2, 'funding-news': 0 });
    expect(found(r)).toEqual({ yc: 18, github: 2, 'funding-news': 0 });
  });
});

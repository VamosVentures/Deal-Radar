import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../lib/store';
import { getDb } from '../db/client';
import { saveCompany, applyFieldUpdate, markRefreshed } from '../db/repos/companies';
import { saveRun, saveScore, recordReviewDecision, recordHubspotSync } from '../db/repos/operations';
import { recordStageDecision } from '../db/repos/stageDecisions';
import { upsertFounderCandidate } from '../db/repos/enrichment';
import { computeCompanyKpis, computeExecutiveKpis, computeFounderKpis, computeHubspotKpis } from '../services/executiveKpis';
import { HOT_THRESHOLD } from '../../shared/scoringThresholds';
import { discoveryQuerySchema, type DiscoveryRun } from '../../shared/discovery';
import type { ImportedCompany } from '../services/imports';

beforeEach(() => store.resetForTests());

const DAY = 86_400_000;
const NOW = new Date('2026-08-05T12:00:00.000Z').getTime();
const baseQuery = discoveryQuerySchema.parse({ sources: ['github'] });

function fixtureCompany(over: Partial<ImportedCompany> = {}): ImportedCompany {
  return {
    id: over.id ?? 'co-1', name: 'Fixture Co', oneLiner: 'Fixture pitch', vertical: 'health',
    subcategory: 'Care', stage: 'Seed', city: 'Austin', state: 'TX', foundedYear: 2024, teamSize: 3,
    traction: { level: 5, note: 'Fixture' },
    founders: [{ name: 'Founder One', role: 'CEO', background: 'Fixture' }],
    evidence: [{ claim: 'Fixture claim', source: 'Fixture', url: 'https://example.com/x', date: '2026-07-01', type: 'News' }],
    flags: [], imported: true,
    ...over,
  };
}

/**
 * Sector + accelerator known, everything else missing — scores 8.3 and is
 * provisional at NOW (same shape as promising-queue.test.ts's fixture).
 * High-Fit counts it since 2026-10-28.
 */
function highFitCompany(over: Partial<ImportedCompany> = {}): ImportedCompany {
  return {
    id: over.id ?? 'co-high', name: `High Fit ${over.id ?? 'Co'}`, oneLiner: 'Warehouse robotics.',
    vertical: 'frontier', subcategory: 'Industrial & warehouse automation',
    stage: 'Unknown', city: 'Unknown', state: '??', foundedYear: 2026, teamSize: 2,
    accelerator: 'Y Combinator (S26)',
    traction: { level: 0, note: 'Unknown — not yet researched' },
    founders: [{ name: 'Unknown founder', role: 'Unknown', background: 'Unknown' }],
    evidence: [{ claim: 'YC listing.', source: 'Y Combinator', url: `https://ycombinator.com/companies/${over.id ?? 'co-high'}`, date: '2026-08-01', type: 'Database record' }],
    flags: [], imported: true,
    ...over,
  } as ImportedCompany;
}

function fixtureRun(id: string, completedAt: string, over: Partial<DiscoveryRun> = {}): DiscoveryRun {
  return {
    id, at: completedAt, completedAt, runType: 'manual', mode: 'live',
    query: baseQuery, sourceResults: [], discovered: 0, updatedExisting: 0, duplicatesSkipped: 0,
    duplicatesIdentified: 0, filteredByPolicy: 0, filteredByThesis: 0, filteredByQuality: 0, preview: false, rejectedByValidation: 0, imported: 0, errors: [],
    apiCalls: 0, modelCalls: 0, estimatedTokens: 0, estimatedCostUsd: 0, durationMs: 0,
    status: 'Completed', initiatedBy: 'test',
    ...over,
  };
}

function insertEnrichmentRun(id: string, at: string, completedAt: string | null, mode: 'apply' | 'dry-run' = 'apply') {
  getDb().prepare(`
    INSERT INTO enrichment_runs (
      id, at, completed_at, mode, scope, companies_attempted, founders_verified, founders_candidate,
      founders_conflicting, founders_exhausted, founders_manual_review, verticals_classified,
      verticals_unclassifiable, stages_named, stages_bounded, stages_conflicting, source_errors, status, initiated_by
    ) VALUES (?, ?, ?, ?, 'all', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, '[]', 'Completed', 'test')
  `).run(id, at, completedAt, mode);
}

function insertFounder(companyId: string, personKey: string, runId: string | undefined, opts: {
  firstSeenAt?: string; reviewedAt?: string | null; reviewDecision?: string | null;
} = {}): void {
  const rowId = upsertFounderCandidate({
    companyId, personKey, fullName: personKey, title: null, sourceUrl: `https://example.com/${personKey}`,
    sourceFamily: 'company-site', sourceType: 'about-page', publishedAt: null,
    supportingText: 'Fixture', matchSignals: [], matchScore: 0.9, confidence: 0.9,
    status: 'verified-founder', runId,
  });
  if (opts.firstSeenAt || opts.reviewedAt !== undefined || opts.reviewDecision !== undefined) {
    getDb().prepare(`
      UPDATE founder_candidates SET
        first_seen_at = COALESCE(?, first_seen_at),
        reviewed_at = ?,
        review_decision = ?
      WHERE id = ?
    `).run(opts.firstSeenAt ?? null, opts.reviewedAt ?? null, opts.reviewDecision ?? null, rowId);
  }
}

describe('Executive Overview KPIs — Companies', () => {
  it('Cumulative: counts every retained company regardless of origin, broken down by vertical, reconciling to the total', () => {
    saveCompany(fixtureCompany({ id: 'co-health-1', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(fixtureCompany({ id: 'co-health-2', vertical: 'health' }), { origin: 'extracted', source: 'discovery:sec', discoverySource: 'sec' });
    saveCompany(fixtureCompany({ id: 'co-fintech-1', vertical: 'fintech' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    // Manually imported (CSV) — no discoverySource — still counts: Cumulative
    // answers "how many companies are in the tool", not "how many did
    // Deal Discovery surface" (that's lastRun/discoveredThisWeek).
    saveCompany(fixtureCompany({ id: 'co-manual-1', vertical: 'health' }), { origin: 'user-entered', source: 'local-csv' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.cumulative.total).toBe(4);
    expect(kpis.cumulative.byVertical.health).toBe(3);
    expect(kpis.cumulative.byVertical.fintech).toBe(1);
    expect(kpis.cumulative.byVertical.frontier).toBe(0); // zero-count verticals still present
    expect(kpis.cumulative.unassigned).toBe(0);
    const sum = Object.values(kpis.cumulative.byVertical).reduce((a, b) => a + b, 0) + kpis.cumulative.unassigned;
    expect(sum).toBe(kpis.cumulative.total);
  });

  it('Last Run: only companies attributed to the most recent COMPLETED run count, not older runs', () => {
    saveRun(fixtureRun('run-old', '2026-08-01T00:00:00.000Z'));
    saveRun(fixtureRun('run-new', '2026-08-04T00:00:00.000Z'));
    saveCompany(fixtureCompany({ id: 'co-old-run', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-old' });
    saveCompany(fixtureCompany({ id: 'co-new-run-1', vertical: 'fintech' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-new' });
    saveCompany(fixtureCompany({ id: 'co-new-run-2', vertical: 'fintech' }), { origin: 'extracted', source: 'discovery:sec', discoverySource: 'sec', discoveryRunId: 'run-new' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.lastRun.runId).toBe('run-new');
    expect(kpis.lastRun.total).toBe(2);
    expect(kpis.lastRun.byVertical.fintech).toBe(2);
    expect(kpis.lastRun.byVertical.health).toBe(0);
  });

  it('Last Run: a Cancelled or Failed run is never "the most recent completed run"', () => {
    saveRun(fixtureRun('run-completed', '2026-08-01T00:00:00.000Z'));
    saveRun(fixtureRun('run-failed', '2026-08-04T00:00:00.000Z', { status: 'Failed' }));
    saveCompany(fixtureCompany({ id: 'co-a' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-completed' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.lastRun.runId).toBe('run-completed');
    expect(kpis.lastRun.total).toBe(1);
  });

  it('Stale boundary: >=14 days old is stale, <14 days is not, for a never-reviewed record', () => {
    saveCompany(fixtureCompany({ id: 'co-stale' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, last_refreshed = NULL, created_at = ? WHERE id = 'co-stale'")
      .run(new Date(NOW - 14 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);

    saveCompany(fixtureCompany({ id: 'co-fresh' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, last_refreshed = NULL, created_at = ? WHERE id = 'co-fresh'")
      .run(new Date(NOW - 14 * DAY + 3600_000).toISOString());
    const kpis = computeCompanyKpis(NOW);
    expect(kpis.stale.total).toBe(1); // co-stale only; co-fresh is one hour under 14 days
  });

  it('Stale: a terminal status (Synced to HubSpot) is never stale regardless of age', () => {
    saveCompany(fixtureCompany({ id: 'co-terminal' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Synced to HubSpot' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-terminal'")
      .run(new Date(NOW - 100 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(0);
  });

  it('Awaiting Review: every company not yet in HubSpot, passed, inactive or disqualified', () => {
    const add = (id: string, reviewStatus?: string) =>
      saveCompany(fixtureCompany({ id }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus });
    const inQueue = ['New', 'Awaiting Review', 'Research Needed', 'Monitor', 'Approved for HubSpot'];
    inQueue.forEach((s, i) => add(`co-in-${i}`, s));
    add('co-in-no-status');
    ['Synced to HubSpot', 'Passed', 'Acquired / Inactive'].forEach((s, i) => add(`co-out-${i}`, s));
    add('co-disqualified', 'New');
    getDb().prepare("UPDATE companies SET quarantined = 1 WHERE id = 'co-disqualified'").run();
    // Already holds a HubSpot record, though its status was never advanced.
    add('co-linked', 'Approved for HubSpot');
    getDb().prepare("UPDATE companies SET hubspot_company_id = '123' WHERE id = 'co-linked'").run();

    expect(computeCompanyKpis(NOW).awaitingReview.total).toBe(inQueue.length + 1);
  });

  it('Stale never exceeds Awaiting Review: with every company old, the two are equal, whatever the statuses', () => {
    // The production mix on 2026-12-16 that showed 167 stale vs 141 awaiting:
    // old disqualified and Approved-for-HubSpot companies counted only as stale.
    const statuses = ['New', 'Awaiting Review', 'Research Needed', 'Monitor', 'Approved for HubSpot', 'Synced to HubSpot', 'Passed', 'Acquired / Inactive'];
    for (const [i, reviewStatus] of statuses.entries()) {
      for (const q of [0, 1]) {
        const id = `co-${i}-${q}`;
        saveCompany(fixtureCompany({ id }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus });
        getDb().prepare('UPDATE companies SET quarantined = ?, discovered_at = NULL, created_at = ? WHERE id = ?')
          .run(q, new Date(NOW - 30 * DAY).toISOString(), id);
      }
    }
    const allOld = computeCompanyKpis(NOW);
    expect(allOld.awaitingReview.total).toBe(5);
    expect(allOld.stale).toEqual(allOld.awaitingReview);

    // A fresh company joins the queue but is not stale.
    saveCompany(fixtureCompany({ id: 'co-fresh' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-fresh'").run(new Date(NOW - DAY).toISOString());
    const withFresh = computeCompanyKpis(NOW);
    expect(withFresh.awaitingReview.total).toBe(6);
    expect(withFresh.stale.total).toBe(5);
  });

  it('High-Fit: the current score >= 8.0 counts whether or not it is provisional; below threshold or quarantined does not', () => {
    // Scored live from the record (2026-10-28) — highFitCompany scores 8.3 provisional, fixtureCompany 6.5.
    saveCompany(highFitCompany({ id: 'co-provisional-high' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(fixtureCompany({ id: 'co-not-hot' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(highFitCompany({ id: 'co-quarantined-high' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET quarantined = 1 WHERE id = 'co-quarantined-high'").run();

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.hot.total).toBe(1);
    expect(kpis.hot.byVertical.frontier).toBe(1);
  });

  it('High-Fit reads the live score, not a stale stored scoring_results row (the card must match the lists)', () => {
    saveCompany(fixtureCompany({ id: 'co-stale-high' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveScore('co-stale-high', { score: 9.9, totalPoints: 99, components: [], exceptions: [], version: 'old', evidenceConfidence: 0.9, explanation: 'x', provisional: false });
    saveCompany(highFitCompany({ id: 'co-stale-low' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveScore('co-stale-low', { score: 2.0, totalPoints: 20, components: [], exceptions: [], version: 'old', evidenceConfidence: 0.2, explanation: 'x', provisional: true });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.hot.total).toBe(1);
    expect(kpis.hot.byVertical.frontier).toBe(1); // co-stale-low, whose CURRENT score is high
  });

  it('vertical breakdown always reconciles, including an out-of-taxonomy value routed to Unassigned', () => {
    saveCompany(fixtureCompany({ id: 'co-weird-vertical', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET vertical = 'not-a-real-vertical' WHERE id = 'co-weird-vertical'").run();

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.cumulative.unassigned).toBe(1);
    const sum = Object.values(kpis.cumulative.byVertical).reduce((a, b) => a + b, 0) + kpis.cumulative.unassigned;
    expect(sum).toBe(kpis.cumulative.total);
  });
});

describe('Executive Overview KPIs — Stealth Founders', () => {
  it('Cumulative: INCLUDES rejected candidates (all retained sourced founders) — rejection is a verdict, not proof it was never sourced; vertical inherited from the associated company', () => {
    saveCompany(fixtureCompany({ id: 'co-f1', vertical: 'sustainability' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f1', 'person-a', undefined);
    insertFounder('co-f1', 'person-b', undefined, { reviewDecision: 'rejected' });

    const kpis = computeFounderKpis(NOW);
    expect(kpis.cumulative.total).toBe(2); // both counted — rejection happens AFTER sourcing
    expect(kpis.cumulative.byVertical.sustainability).toBe(2);
  });

  it('Hot: a rejected candidate is excluded even if its company scores >= 8 — it is not a live prospect', () => {
    saveCompany(highFitCompany({ id: 'co-f1b' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f1b', 'person-hot', undefined);
    insertFounder('co-f1b', 'person-rejected', undefined, { reviewDecision: 'rejected' });

    const kpis = computeFounderKpis(NOW);
    expect(kpis.hot.total).toBe(1); // person-rejected excluded despite the company's hot score
  });

  it('Last Run: attributed to the most recent completed (apply-mode) enrichment run', () => {
    saveCompany(fixtureCompany({ id: 'co-f2', vertical: 'fow' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertEnrichmentRun('enr-old', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z');
    insertEnrichmentRun('enr-new', '2026-08-04T00:00:00.000Z', '2026-08-04T01:00:00.000Z');
    insertFounder('co-f2', 'person-old', 'enr-old');
    insertFounder('co-f2', 'person-new', 'enr-new');

    const kpis = computeFounderKpis(NOW);
    expect(kpis.lastRun.runId).toBe('enr-new');
    expect(kpis.lastRun.total).toBe(1);
  });

  it('Stale: 14-day fixed rule uses reviewed_at when present, else first_seen_at', () => {
    saveCompany(fixtureCompany({ id: 'co-f3' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f3', 'person-never-reviewed', undefined, { firstSeenAt: new Date(NOW - 15 * DAY).toISOString() });
    insertFounder('co-f3', 'person-recently-reviewed', undefined, {
      firstSeenAt: new Date(NOW - 30 * DAY).toISOString(),
      reviewedAt: new Date(NOW - 1 * DAY).toISOString(),
    });

    const kpis = computeFounderKpis(NOW);
    expect(kpis.stale.total).toBe(1); // only the never-reviewed, 15-day-old one
  });

  it('Hot: inherited from the associated company score, not an independent founder score', () => {
    saveCompany(highFitCompany({ id: 'co-f4' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f4', 'person-hot', undefined);

    saveCompany(fixtureCompany({ id: 'co-f5' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f5', 'person-not-hot', undefined);

    const kpis = computeFounderKpis(NOW);
    expect(kpis.hot.total).toBe(1);
    expect(kpis.hot.byVertical.frontier).toBe(1);
  });

  it('High-Fit founders: a provisional company score counts; a quarantined company does not', () => {
    saveCompany(highFitCompany({ id: 'co-f6' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f6', 'person-provisional', undefined);

    saveCompany(highFitCompany({ id: 'co-f7' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-f7', 'person-quarantined', undefined);
    getDb().prepare("UPDATE companies SET quarantined = 1 WHERE id = 'co-f7'").run();

    expect(computeFounderKpis(NOW).hot.total).toBe(1);
  });
});

describe('Executive Overview KPIs — combined payload', () => {
  it('computeExecutiveKpis returns both halves, not partial, under normal conditions', () => {
    saveCompany(fixtureCompany({ id: 'co-combined' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    const kpis = computeExecutiveKpis(NOW);
    expect(kpis.partial).toBe(false);
    expect(kpis.errors).toEqual([]);
    expect(kpis.companies).not.toBeNull();
    expect(kpis.founders).not.toBeNull();
    expect(kpis.lastUpdated).toBe(new Date(NOW).toISOString());
  });

  it('"last updated" is when the numbers last changed, not when they were last computed', () => {
    saveCompany(fixtureCompany({ id: 'co-a' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    const first = computeExecutiveKpis(NOW);
    expect(first.lastUpdated).toBe(new Date(NOW).toISOString());

    // Same numbers an hour later: the label stays put, only checkedAt moves.
    const later = computeExecutiveKpis(NOW + 3_600_000);
    expect(later.lastUpdated).toBe(new Date(NOW).toISOString());
    expect(later.checkedAt).toBe(new Date(NOW + 3_600_000).toISOString());

    // A new company two hours in changes Cumulative: the label moves.
    saveCompany(fixtureCompany({ id: 'co-b', name: 'Second Co' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    const changed = computeExecutiveKpis(NOW + 7_200_000);
    expect(changed.lastUpdated).toBe(new Date(NOW + 7_200_000).toISOString());
    expect(computeExecutiveKpis(NOW + 9_000_000).lastUpdated).toBe(new Date(NOW + 7_200_000).toISOString());
  });

  it('a change that comes from time alone (a company turning stale) also moves "last updated"', () => {
    saveCompany(fixtureCompany({ id: 'co-aging' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-aging'")
      .run(new Date(NOW - 13 * DAY).toISOString());
    // First computation: seeded from the company's creation (see the next test).
    expect(computeExecutiveKpis(NOW).lastUpdated).toBe(new Date(NOW - 13 * DAY).toISOString());
    const twoDaysOn = NOW + 2 * DAY;
    expect(computeExecutiveKpis(twoDaysOn).companies!.stale.total).toBe(1);
    expect(computeExecutiveKpis(twoDaysOn + 1000).lastUpdated).toBe(new Date(twoDaysOn).toISOString());
  });

  it('the first time, "last updated" starts from the latest real activity rather than the first page load', () => {
    saveCompany(fixtureCompany({ id: 'co-seed' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    const created = new Date(NOW - 3 * DAY).toISOString();
    getDb().prepare("UPDATE companies SET created_at = ? WHERE id = 'co-seed'").run(created);
    expect(computeExecutiveKpis(NOW).lastUpdated).toBe(created);
  });

  it('HOT_THRESHOLD constant matches the documented Hot boundary of 8', () => {
    expect(HOT_THRESHOLD).toBe(8);
  });
});

describe('Human review vs. automated refresh (regression coverage for the Stale correction)', () => {
  it('an explicit human review action (recordReviewDecision) makes a company NOT stale', () => {
    saveCompany(fixtureCompany({ id: 'co-reviewed' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-reviewed'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    // Old enough to be stale by discovery date alone...
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);
    // ...until an interactive analyst-route action reviews it (a status
    // change, "Mark reviewed", a note, or a founder-candidate decision
    // recorded against this company — all route through this same
    // function; "Refresh live research" is the one exception, covered
    // below, since it does not by itself represent analyst judgment).
    recordReviewDecision({ subjectType: 'company', subjectId: 'co-reviewed', decision: 'Awaiting Review', actor: 'analyst@vamos.test' });
    expect(computeCompanyKpis(NOW).stale.total).toBe(0);
  });

  it('"Mark reviewed" (decision=\'refreshed\') counts as review', () => {
    saveCompany(fixtureCompany({ id: 'co-mark-reviewed' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-mark-reviewed'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);
    recordReviewDecision({ subjectType: 'company', subjectId: 'co-mark-reviewed', decision: 'refreshed', actor: 'team' });
    expect(computeCompanyKpis(NOW).stale.total).toBe(0);
  });

  it('a manual note action (decision=\'note-added\') counts as review', () => {
    saveCompany(fixtureCompany({ id: 'co-noted' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-noted'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);
    recordReviewDecision({ subjectType: 'company', subjectId: 'co-noted', decision: 'note-added', actor: 'analyst@vamos.test', reason: 'Internal note 1' });
    expect(computeCompanyKpis(NOW).stale.total).toBe(0);
  });

  it('a founder-candidate decision recorded against its company counts as review (it explicitly records a company-level decision)', () => {
    saveCompany(fixtureCompany({ id: 'co-founder-reviewed' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-founder-reviewed'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);
    // Mirrors server/routes/enrichment.ts's founder-review route exactly:
    // reviewing a founder ALSO explicitly logs a company-level decision.
    recordReviewDecision({ subjectType: 'company', subjectId: 'co-founder-reviewed', decision: 'founder-confirmed', actor: 'analyst@vamos.test', reason: 'Founder candidate 42' });
    expect(computeCompanyKpis(NOW).stale.total).toBe(0);
  });

  it('"Refresh live research" by ITSELF does NOT count as review — no analyst judgment was exercised', () => {
    saveCompany(fixtureCompany({ id: 'co-refresh-research-only' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-refresh-research-only'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);
    // Mirrors server/services/companyRefresh.ts's exact call shape,
    // including countsAsCompanyReview: false.
    recordReviewDecision({
      subjectType: 'company', subjectId: 'co-refresh-research-only', decision: 'refresh-research', actor: 'team',
      reason: '2 new evidence item(s), 1 field(s) updated, 0 conflict(s), score 5.0 → 6.0', countsAsCompanyReview: false,
    });
    expect(computeCompanyKpis(NOW).stale.total).toBe(1); // still stale — refresh-research alone is not judgment
  });

  it('the AUTOMATED bulk refresh (markRefreshed — server/services/refresh.ts) does NOT count as review and does NOT clear Stale', () => {
    saveCompany(fixtureCompany({ id: 'co-auto-refreshed' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-auto-refreshed'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);

    // This is exactly what the automated connector-refresh sweep does to
    // many companies at once — no human looked at any specific one.
    markRefreshed(['co-auto-refreshed'], new Date(NOW).toISOString().slice(0, 10));
    expect(computeCompanyKpis(NOW).stale.total).toBe(1); // still stale — last_refreshed must never substitute for review
  });

  it('automated enrichment field updates (applyFieldUpdate) cannot reset Stale — no code path from enrichment writes last_reviewed_at', () => {
    saveCompany(fixtureCompany({ id: 'co-enriched' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET discovered_at = NULL, created_at = ? WHERE id = 'co-enriched'")
      .run(new Date(NOW - 30 * DAY).toISOString());
    expect(computeCompanyKpis(NOW).stale.total).toBe(1);

    // Simulates exactly what server/services/enrichment.ts does on every
    // researched company: write researched facts onto the row via
    // applyFieldUpdate. This must never touch last_reviewed_at.
    applyFieldUpdate('co-enriched', 'stage', 'Seed', 'extracted', 'enrichment:test');
    expect(computeCompanyKpis(NOW).stale.total).toBe(1); // still stale — enrichment is not review
  });
});

describe('Cumulative (all retained records) across non-active workflow states', () => {
  it('Cumulative includes Passed, Monitor, and Approved-for-HubSpot companies, not only New/Awaiting Review', () => {
    saveCompany(fixtureCompany({ id: 'co-passed', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Passed' });
    saveCompany(fixtureCompany({ id: 'co-monitor', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Monitor' });
    saveCompany(fixtureCompany({ id: 'co-synced', vertical: 'health' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Synced to HubSpot' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.cumulative.total).toBe(3);
    expect(kpis.cumulative.byVertical.health).toBe(3);
  });

  it('Cumulative excludes a confirmed duplicate (status=merged) but a Passed record of the same age still counts', () => {
    saveCompany(fixtureCompany({ id: 'co-merged-away' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare("UPDATE companies SET status = 'merged', merged_into = 'co-passed-2' WHERE id = 'co-merged-away'").run();
    saveCompany(fixtureCompany({ id: 'co-passed-2' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Passed' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.cumulative.total).toBe(1); // only co-passed-2; the merged row is excluded
  });

  it('cross-source: a company enriched with evidence from multiple sources is still ONE row, counted once', () => {
    // One company row regardless of how many sources' evidence was
    // merged into it (server/sourcing/enrich.ts mergeIntoRun appends
    // evidence to the SAME row rather than creating a second one) —
    // Cumulative counts rows, so this can never double-count.
    saveCompany(fixtureCompany({
      id: 'co-multi-source',
      evidence: [
        { claim: 'From YC', source: 'YC', url: 'https://example.com/yc', date: '2026-07-01', type: 'Database record' },
        { claim: 'From SEC', source: 'SEC', url: 'https://example.com/sec', date: '2026-07-02', type: 'Filing' },
      ],
    }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.cumulative.total).toBe(1);
  });
});

describe('Run labeling and partial-run disclosure', () => {
  it('Companies Last Run is labeled and typed as a real discovery/sourcing run', () => {
    saveRun(fixtureRun('run-x', '2026-08-01T00:00:00.000Z'));
    saveCompany(fixtureCompany({ id: 'co-x' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-x' });
    const kpis = computeCompanyKpis(NOW);
    expect(kpis.lastRun.runType).toBe('discovery');
    expect(kpis.lastRun.runLabel).toBe('Company-sourcing run');
    expect(kpis.lastRun.runStatus).toBe('Completed');
    expect(kpis.lastRun.isPartial).toBe(false);
  });

  it('Founders Last Run is labeled and typed as an enrichment run — never described as a founder-sourcing run', () => {
    saveCompany(fixtureCompany({ id: 'co-y' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertEnrichmentRun('enr-x', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z');
    insertFounder('co-y', 'person-y', 'enr-x');
    const kpis = computeFounderKpis(NOW);
    expect(kpis.lastRun.runType).toBe('enrichment');
    expect(kpis.lastRun.runLabel).toBe('Latest enrichment run');
    expect(kpis.lastRun.runLabel.toLowerCase()).not.toMatch(/sourcing/);
    expect(kpis.lastRun.runStatus).toBe('Completed');
  });

  it('a Failed enrichment run is never selected as the founders "last run"', () => {
    saveCompany(fixtureCompany({ id: 'co-z' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertEnrichmentRun('enr-ok', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z');
    // A failed run, more recent, must be skipped.
    getDb().prepare(`
      INSERT INTO enrichment_runs (id, at, completed_at, mode, scope, companies_attempted, founders_verified,
        founders_candidate, founders_conflicting, founders_exhausted, founders_manual_review, verticals_classified,
        verticals_unclassifiable, stages_named, stages_bounded, stages_conflicting, source_errors, status, initiated_by)
      VALUES ('enr-failed', '2026-08-02T00:00:00.000Z', '2026-08-02T01:00:00.000Z', 'apply', 'all', 0,0,0,0,0,0,0,0,0,0,0, '[]', 'Failed', 'test')
    `).run();
    insertFounder('co-z', 'person-z', 'enr-ok');

    const kpis = computeFounderKpis(NOW);
    expect(kpis.lastRun.runId).toBe('enr-ok');
  });

  it('Companies: a Completed-with-warnings run discloses warning count and affected sources, never presented as fully successful', () => {
    saveRun(fixtureRun('run-partial', '2026-08-01T00:00:00.000Z', {
      status: 'Completed with warnings',
      sourceResults: [
        { sourceId: 'github', mode: 'live', found: 5, detail: 'ok' },
        { sourceId: 'sec', mode: 'failed', found: 0, detail: 'timed out', failureKind: 'timeout' },
        { sourceId: 'grants', mode: 'skipped', found: 0, detail: 'budget exhausted' },
      ],
    }));
    saveCompany(fixtureCompany({ id: 'co-partial' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', discoveryRunId: 'run-partial' });

    const kpis = computeCompanyKpis(NOW);
    expect(kpis.lastRun.runStatus).toBe('Completed with warnings');
    expect(kpis.lastRun.isPartial).toBe(true);
    expect(kpis.lastRun.warningCount).toBe(2);
    expect(kpis.lastRun.affectedSources.sort()).toEqual(['grants', 'sec']);
    expect(kpis.lastRun.total).toBe(1); // the valid count is still reported, not hidden
  });

  it('Founders: a Completed-with-warnings enrichment run discloses its source errors', () => {
    saveCompany(fixtureCompany({ id: 'co-fpartial' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    getDb().prepare(`
      INSERT INTO enrichment_runs (id, at, completed_at, mode, scope, companies_attempted, founders_verified,
        founders_candidate, founders_conflicting, founders_exhausted, founders_manual_review, verticals_classified,
        verticals_unclassifiable, stages_named, stages_bounded, stages_conflicting, source_errors, status, initiated_by)
      VALUES ('enr-partial', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z', 'apply', 'all', 0,0,0,0,0,0,0,0,0,0,0, ?, 'Completed with warnings', 'test')
    `).run(JSON.stringify([{ sourceFamily: 'company-site', detail: 'timeout', count: 3 }]));
    insertFounder('co-fpartial', 'person-fp', 'enr-partial');

    const kpis = computeFounderKpis(NOW);
    expect(kpis.lastRun.isPartial).toBe(true);
    expect(kpis.lastRun.warningCount).toBe(3);
    expect(kpis.lastRun.affectedSources).toEqual(['company-site']);
  });

  it('vertical breakdown still reconciles exactly after the Cumulative/Hot semantics changes', () => {
    saveCompany(fixtureCompany({ id: 'co-recon-1', vertical: 'fow' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc', reviewStatus: 'Passed' });
    saveCompany(fixtureCompany({ id: 'co-recon-2' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    insertFounder('co-recon-2', 'person-recon-a', undefined);
    insertFounder('co-recon-2', 'person-recon-b', undefined, { reviewDecision: 'rejected' });

    const companyKpis = computeCompanyKpis(NOW);
    const founderKpis = computeFounderKpis(NOW);
    for (const breakdown of [companyKpis.cumulative, companyKpis.stale, companyKpis.hot, founderKpis.cumulative, founderKpis.stale, founderKpis.hot]) {
      const sum = Object.values(breakdown.byVertical).reduce((a, b) => a + b, 0) + breakdown.unassigned;
      expect(sum).toBe(breakdown.total);
    }
  });
});

describe('HubSpot KPIs — sent to Live Deals vs Passed/Revisit pipeline', () => {
  const sync = (companyId: string, radarStage: string | null, outcome: 'ok' | 'error' = 'ok', vertical = 'Health & Wellness') =>
    recordHubspotSync({
      companyId, action: outcome === 'ok' ? 'created' : 'sync-failed', outcome, detail: 'fixture',
      hubspotCompanyId: outcome === 'ok' ? `hs-${companyId}` : null,
      payload: radarStage ? { radarStage, deal: { vertical } } : undefined,
    });

  it('splits successful syncs by pipeline, by vertical and by stage', () => {
    saveCompany(fixtureCompany({ id: 'co-live', vertical: 'fintech' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(fixtureCompany({ id: 'co-live2', name: 'Live Two' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(fixtureCompany({ id: 'co-pass', name: 'Pass Co' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    sync('co-live', 'To Be Reviewed');
    sync('co-live2', 'Intro Meeting');
    sync('co-pass', 'Not A Fit');
    const k = computeHubspotKpis();
    expect(k.livePipeline.total).toBe(2);
    expect(k.livePipeline.byVertical.fintech).toBe(1);
    expect(k.livePipeline.byVertical.health).toBe(1);
    expect(k.livePipeline.byStage['To Be Reviewed']).toBe(1);
    expect(k.livePipeline.byStage['Intro Meeting']).toBe(1);
    expect(k.livePipeline.byStage['Portfolio Company']).toBe(0);
    expect(k.passedPipeline.total).toBe(1);
    expect(k.passedPipeline.byStage['Not A Fit']).toBe(1);
    expect(Object.keys(k.passedPipeline.byStage)).toEqual(['Not A Fit', 'Revisit in 6 months', 'Revisit in 1 year', 'Revisit in + 1 year']);
  });

  it('ignores failed syncs and counts a company once, at its latest successful stage', () => {
    saveCompany(fixtureCompany({ id: 'co-x' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    saveCompany(fixtureCompany({ id: 'co-fail', name: 'Fail Co' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    sync('co-fail', 'To Be Reviewed', 'error');
    sync('co-x', 'Not A Fit');
    sync('co-x', 'Intro Meeting');
    sync('co-x', 'Intro Meeting', 'error');
    const k = computeHubspotKpis();
    expect(k.livePipeline.total).toBe(1);
    expect(k.passedPipeline.total).toBe(0);
  });

  it('still counts a company removed from the Radar after it was sent, under the payload vertical', () => {
    sync('co-gone', 'Revisit in 6 months', 'ok', 'Fintech');
    const k = computeHubspotKpis();
    expect(k.passedPipeline.total).toBe(1);
    expect(k.passedPipeline.byVertical.fintech).toBe(1);
  });

  it('falls back to the recorded stage decision when a sync stored no stage', () => {
    saveCompany(fixtureCompany({ id: 'co-old' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    sync('co-old', null);
    recordStageDecision({ companyId: 'co-old', hubspotStage: 'Company Dilligence', passReasons: [], passNotes: null, decidedBy: null });
    expect(computeHubspotKpis().livePipeline.byStage['Company Dilligence']).toBe(1);
  });

  it('is part of the combined payload and of "last updated"', () => {
    saveCompany(fixtureCompany({ id: 'co-y' }), { origin: 'extracted', source: 'discovery:yc', discoverySource: 'yc' });
    computeExecutiveKpis(NOW);
    sync('co-y', 'To Be Reviewed');
    const k = computeExecutiveKpis(NOW + 60_000);
    expect(k.hubspot?.livePipeline.total).toBe(1);
    expect(k.lastUpdated).toBe(new Date(NOW + 60_000).toISOString());
  });
});

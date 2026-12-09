import { describe, expect, it } from 'vitest';
import { reviewIsDone } from '../../shared/integrations';

// The Overview Fit ranking hides companies for which this is true
// (Andrew, 2026-12-09: only companies awaiting review belong in the Top 10).
describe('reviewIsDone', () => {
  it('is true once a company is in HubSpot, passed, or acquired / inactive', () => {
    expect(reviewIsDone('Synced to HubSpot')).toBe(true);
    expect(reviewIsDone('Passed')).toBe(true);
    expect(reviewIsDone('Acquired / Inactive')).toBe(true);
  });

  it('is true for any status when the company already has a HubSpot record', () => {
    expect(reviewIsDone('Awaiting Review', '12345')).toBe(true);
  });

  it('is false while the company is still awaiting review', () => {
    for (const s of ['New', 'Awaiting Review', 'Research Needed', 'Monitor']) expect(reviewIsDone(s)).toBe(false);
    expect(reviewIsDone(undefined)).toBe(false);
    expect(reviewIsDone('Awaiting Review', null)).toBe(false);
  });

  it('keeps Approved for HubSpot on the list: the HubSpot step has not finished', () => {
    expect(reviewIsDone('Approved for HubSpot')).toBe(false);
  });
});

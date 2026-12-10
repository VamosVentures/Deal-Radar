import { test, expect } from '@playwright/test';

/**
 * Overview clean-up (Andrew, 2026-12-09): no header blurb, no "Stale
 * companies (admin threshold)" list, and Coverage by sector sits below
 * the Fit ranking instead of beside it.
 */
test('Overview: no blurb, no stale list, Coverage by sector below the ranking', async ({ page }) => {
  await page.goto('/');
  const ranking = page.getByRole('heading', { name: 'VamosVentures Fit ranking' });
  const coverage = page.getByRole('heading', { name: 'Coverage by sector' });
  await expect(ranking).toBeVisible();
  await expect(coverage).toBeVisible();

  await expect(page.getByText(/Ranked by VamosVentures Fit Score/)).toHaveCount(0);
  await expect(page.getByText(/Stale companies \(admin threshold/i)).toHaveCount(0);

  const r = await ranking.boundingBox();
  const c = await coverage.boundingBox();
  expect(r && c && c.y > r.y + r.height).toBe(true);
});

import { test, expect } from '@playwright/test';

/**
 * Overview clean-up (Andrew, 2026-12-09): no header blurb, no "Stale
 * companies (admin threshold)" list, and Coverage by sector sits below
 * the Fit ranking instead of beside it.
 */
test('Overview: no blurb, no stale list, no ranking note, Coverage by sector below the ranking with full sector names', async ({ page }) => {
  await page.goto('/');
  const ranking = page.getByRole('heading', { name: 'VamosVentures Fit ranking' });
  const coverage = page.getByRole('heading', { name: 'Coverage by sector' });
  await expect(ranking).toBeVisible();
  await expect(coverage).toBeVisible();

  await expect(page.getByText(/Ranked by VamosVentures Fit Score/)).toHaveCount(0);
  await expect(page.getByText(/Stale companies \(admin threshold/i)).toHaveCount(0);
  await expect(page.getByText(/Awaiting review only\./)).toHaveCount(0);

  // The chart uses the full sector names.
  const chart = page.locator('section', { has: coverage });
  for (const name of ['Health & Wellness', 'FinTech', 'Future of Work', 'Sustainability', 'Frontier']) {
    await expect(chart.getByText(name, { exact: true })).toBeVisible();
  }
  for (const short of ['Health', 'Work', 'Sustain']) {
    await expect(chart.getByText(short, { exact: true })).toHaveCount(0);
  }

  const r = await ranking.boundingBox();
  const c = await coverage.boundingBox();
  expect(r && c && c.y > r.y + r.height).toBe(true);
});

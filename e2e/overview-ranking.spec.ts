import { test, expect } from '@playwright/test';

/**
 * The Overview's VamosVentures Fit ranking lists only companies still
 * awaiting review (Andrew, 2026-12-09): one synced to HubSpot drops off,
 * and the Sector shortlists panel is gone from the page.
 */
test.describe('Overview — Fit ranking shows companies awaiting review only', () => {
  test('a company synced to HubSpot drops off the ranking, and the Sector shortlists are gone', async ({ page }) => {
    const name = 'E2E FinTech Fixture Co';
    const data = await (await page.request.get('/api/companies/imported')).json() as {
      companies: { id: string; name: string }[];
      companyMeta: Record<string, { reviewStatus?: string }>;
    };
    const company = data.companies.find((c) => c.name === name);
    expect(company, `${name} is seeded`).toBeTruthy();
    const id = company!.id;
    const original = data.companyMeta[id]?.reviewStatus ?? 'New';

    const ranking = page.locator('section', { has: page.getByRole('heading', { name: 'VamosVentures Fit ranking' }) });
    try {
      await page.goto('/');
      await expect(ranking.getByTestId('ranking-awaiting-note')).toBeVisible();
      await ranking.getByRole('button', { name: 'All', exact: true }).click();
      await expect(ranking.getByRole('link', { name, exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Sector shortlists' })).toHaveCount(0);

      const set = await page.request.post(`/api/companies/${id}/status`, { data: { status: 'Synced to HubSpot', actor: 'e2e' } });
      expect(set.ok()).toBe(true);

      await page.reload();
      await ranking.getByRole('button', { name: 'All', exact: true }).click();
      await expect(ranking.getByRole('link', { name: 'E2E Health Fixture Co', exact: true })).toBeVisible();
      await expect(ranking.getByRole('link', { name, exact: true })).toHaveCount(0);
    } finally {
      await page.request.post(`/api/companies/${id}/status`, { data: { status: original, actor: 'e2e' } });
    }
  });
});

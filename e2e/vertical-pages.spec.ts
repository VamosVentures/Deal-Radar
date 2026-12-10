import { test, expect } from '@playwright/test';

/**
 * Vertical pages have no search, filter or checkbox controls (Andrew,
 * 2026-12-09). They are All Deals pre-filtered by `?vertical=`, so this
 * also checks All Deals keeps its filters and that nothing set there
 * carries over, unseen, into a vertical page.
 */
test.describe('Vertical pages — no filters', () => {
  test('a vertical page lists only its vertical, with no filter controls', async ({ page }) => {
    await page.goto('/companies?vertical=health');
    await expect(page.getByText('E2E Health Fixture Co')).toBeVisible();
    await expect(page.getByText('E2E FinTech Fixture Co')).toHaveCount(0);

    await expect(page.getByTestId('vertical-page-bar')).toBeVisible();
    await expect(page.getByTestId('vertical-page-bar').getByRole('button', { name: 'Export CSV' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Search companies' })).toHaveCount(0);
    await expect(page.getByRole('group', { name: /Filter by vertical/ })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Filter by stage' })).toHaveCount(0);
    await expect(page.getByText(/Show disqualified/)).toHaveCount(0);
    await expect(page.getByText(/Opportunity & evidence/i)).toHaveCount(0);
  });

  test('each vertical page is titled with its vertical, in the heading and the breadcrumb, with no blurb', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const [id, name] of [['health', 'Health & Wellness'], ['fintech', 'FinTech'], ['fow', 'Future of Work'], ['sustainability', 'Sustainability'], ['frontier', 'Frontier']]) {
      await page.goto(`/companies?vertical=${id}`);
      await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
      await expect(page.getByTestId('breadcrumb-section')).toHaveText(name);
      await expect(page.getByRole('heading', { name: 'All Deals', level: 1 })).toHaveCount(0);
      await expect(page.getByText(/Every retained deal across every vertical/)).toHaveCount(0);
    }
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'All Deals', level: 1 })).toBeVisible();
    await expect(page.getByTestId('breadcrumb-section')).toHaveText('All Deals');
    await expect(page.getByText(/Every retained deal across every vertical/)).toBeVisible();
  });

  test('All Deals keeps its filters, and a search there does not follow you into a vertical page', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/companies');
    const search = page.getByRole('textbox', { name: 'Search companies' });
    await expect(search).toBeVisible();
    await expect(page.getByTestId('vertical-page-bar')).toHaveCount(0);

    // A search that hides the Health fixture on All Deals...
    await search.fill('E2E FinTech Fixture');
    await expect(page.getByText('E2E Health Fixture Co')).toHaveCount(0);

    // ...must not stay applied once you open the Health page from the sidebar.
    await page.getByRole('link', { name: 'Health & Wellness', exact: true }).click();
    await expect(page).toHaveURL(/vertical=health/);
    await expect(page.getByText('E2E Health Fixture Co')).toBeVisible();
  });
});

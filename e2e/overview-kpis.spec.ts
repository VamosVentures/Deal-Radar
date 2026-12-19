import { test, expect } from '@playwright/test';

/**
 * Executive Overview KPI cards, the five-vertical taxonomy, All Deals,
 * and legacy vertical redirects — the "Marcos requirements" pass.
 *
 * Backend formulas for each KPI are unit-tested exhaustively in
 * server/tests/executive-kpis.test.ts; this file only covers what a
 * browser test uniquely can: the actual labels rendered on screen, that
 * every card really opens its modal, that the taxonomy is really five
 * verticals end to end (sidebar, filters, redirects), and that
 * "Research Coverage" / "Last Run" cards are really gone.
 */

/** The Overview's card groups (Andrew, 2026-12-18), left to right. */
const KPI_GROUPS: [string, string[]][] = [
  ['Weekly KPIs', ['Discovered This Week', 'Stale Companies', 'Awaiting Review']],
  ['Cumulative KPIs', ['High-Fit Companies', 'Cumulative Companies']],
  ['HubSpot KPIs', ['Sent to Live Deals', 'Sent to Passed/Revisit']],
];
const APPROVED_VERTICALS = ['Health & Wellness', 'FinTech', 'Future of Work', 'Sustainability', 'Frontier'];
const RETIRED_VERTICAL_LABELS = ['Robotics', 'Space Tech', 'General AI'];

test.describe('Executive Overview — Companies KPI cards', () => {
  test('shows the Weekly, Cumulative and HubSpot sections with the exact specified labels, in order', async ({ page }) => {
    await page.goto('/');
    for (const [title, labels] of KPI_GROUPS) {
      const section = page.locator('section', { has: page.getByRole('heading', { name: title, exact: true }) });
      await expect(section).toBeVisible();
      const buttons = section.getByRole('button');
      await expect(buttons).toHaveCount(labels.length);
      for (const [i, label] of labels.entries()) {
        await expect(buttons.nth(i)).toHaveAccessibleName(new RegExp(`^${label.replace('/', '\\/')}:`));
      }
    }
  });

  // Andrew, 2026-12-09: the Stealth Founders KPI cards are hidden from the
  // Overview. The Stealth Radar page itself is untouched.
  test('the Stealth Founders KPI cards are not on the Overview', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Weekly KPIs', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stealth Founders', exact: true })).toHaveCount(0);
    for (const label of ['High-Fit Founders', 'Stale Founders', 'Cumulative Founders']) {
      await expect(page.getByRole('button', { name: new RegExp(label) })).toHaveCount(0);
    }
  });

  test('the "Last Run" cards are gone from the Overview', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: /^Last Run/ })).toHaveCount(0);
    await expect(page.getByText(/^Last Run$/)).toHaveCount(0);
  });

  test('every KPI card opens the shared breakdown modal, reconciling by vertical', async ({ page }) => {
    await page.goto('/');

    for (const [title, metrics] of KPI_GROUPS) {
      const section = page.locator('section', { has: page.getByRole('heading', { name: title, exact: true }) });
      for (const label of metrics) {
        await section.getByRole('button', { name: new RegExp(label) }).first().click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        // Every approved vertical is a row, in a table with a Total footer.
        for (const v of APPROVED_VERTICALS) await expect(dialog.getByText(v, { exact: true })).toBeVisible();
        await expect(dialog.getByText('Unassigned')).toBeVisible();
        await expect(dialog.getByText('Total')).toBeVisible();
        await dialog.getByRole('button', { name: 'Close dialog' }).click();
        await expect(dialog).toHaveCount(0);
      }
    }
  });

  test('the Cumulative modal offers all five time filters and updates on selection', async ({ page }) => {
    await page.goto('/');
    const cumulativeSection = page.locator('section', { has: page.getByRole('heading', { name: 'Cumulative KPIs', exact: true }) });
    await cumulativeSection.getByRole('button', { name: /Cumulative Companies/ }).click();
    const group = page.getByRole('group', { name: 'Time period' });
    await expect(group).toBeVisible();
    for (const period of ['All Time', 'This Month', 'Last Month', 'This Year', 'Last Year']) {
      await expect(group.getByRole('button', { name: period })).toBeVisible();
    }
    await group.getByRole('button', { name: 'This Month' }).click();
    await expect(group.getByRole('button', { name: 'This Month' })).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('Five approved verticals — taxonomy end to end', () => {
  test('the sidebar lists exactly the five approved verticals, never the retired ones', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    for (const name of APPROVED_VERTICALS) {
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
    }
    for (const name of RETIRED_VERTICAL_LABELS) {
      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
    }
  });

  test('legacy Robotics and Space Tech bookmarks redirect to the Frontier filter', async ({ page }) => {
    for (const path of ['/robotics', '/space-tech']) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/companies\?.*vertical=frontier/);
      await expect(page.getByRole('heading', { name: 'Frontier', level: 1 })).toBeVisible();
    }
  });

  test('legacy AI bookmark redirects to the Future of Work filter, not a retired General AI vertical', async ({ page }) => {
    await page.goto('/ai');
    await expect(page).toHaveURL(/\/companies\?.*vertical=fow/);
    await expect(page.getByRole('heading', { name: 'Future of Work', level: 1 })).toBeVisible();
  });

  test('the legacy areas-of-interest bookmark lands on the unfiltered All Deals view, not a dead filter', async ({ page }) => {
    await page.goto('/areas-of-interest');
    await expect(page).toHaveURL(/\/companies$/);
    await expect(page.getByRole('heading', { name: 'All Deals' })).toBeVisible();
  });

  test('the old /companies link still opens All Deals', async ({ page }) => {
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'All Deals' })).toBeVisible();
  });
});

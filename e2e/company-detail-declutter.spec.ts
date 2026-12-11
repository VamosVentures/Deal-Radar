import { test, expect } from '@playwright/test';

/**
 * Opening a company (Andrew, 2026-12-09): only the fit score, Team actions
 * and Company overview are open. Thesis fit onward, Opportunity status and
 * On this record start collapsed. No "Provisional" block and no source
 * tags ("user-entered", "extracted public info", "missing", "not assessed").
 */
test.describe('Company detail — decluttered', () => {
  test('opens with only the score, Team actions and Company overview showing', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto('/companies');
    await page.getByText('E2E Health Fixture Co').first().click();

    await expect(page.getByText('VamosVentures Fit Score').first()).toBeVisible();
    await expect(page.getByText('Team actions')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add to HubSpot' })).toBeVisible();
    await expect(page.getByText(/Every external step gets a human review screen first/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /Company overview/ })).toBeVisible();

    // Collapsed: titles show, contents do not.
    const status = page.getByTestId('opportunity-status');
    await expect(status).toBeVisible();
    await expect(status).not.toHaveAttribute('open', '');
    await expect(page.getByTestId('on-this-record')).not.toHaveAttribute('open', '');
    const sections = page.getByTestId('memo-section');
    await expect(sections.first()).toBeVisible();
    for (const d of await sections.all()) await expect(d).not.toHaveAttribute('open', '');
    await expect(sections.filter({ hasText: /Thesis fit/ }).locator('summary')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Explain fit' })).toBeHidden();

    // No provisional block, no source tags.
    await expect(page.getByText(/Provisional — not a fully assessed score/)).toHaveCount(0);
    // The score appears once: no small "VamosVentures Fit Score: 5.4/10" repeat.
    await expect(page.getByText("VamosVentures Fit Score:", { exact: true })).toHaveCount(0);
    await expect(page.getByText('Provisional', { exact: true })).toHaveCount(0);
    for (const tag of ['user-entered', 'extracted public info', 'missing', 'not assessed', 'sourced']) {
      await expect(page.getByText(new RegExp(`^${tag}$`, 'i'))).toHaveCount(0);
    }

    // A collapsed section opens on a click of its title.
    await page.getByTestId('memo-section').locator('summary', { hasText: 'AI analysis' }).click();
    await expect(page.getByRole('button', { name: 'Explain fit' })).toBeVisible();
  });

  // Andrew, 2026-12-09: Company overview names where the company came from.
  // The seeded fixture came in through the CSV upload with a source URL.
  test('Company overview shows the Source: spreadsheet, plus the link the sheet gave', async ({ page }) => {
    await page.goto('/companies');
    await page.getByText('E2E Health Fixture Co').first().click();
    const row = page.getByTestId('company-source-row');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Spreadsheet');
    const link = row.getByRole('link');
    await expect(link).toHaveAttribute('href', 'https://example.com/e2e-health-fixture');
    await expect(link).toHaveAttribute('target', '_blank');
  });

  // Andrew, 2026-12-09 (to-do #1): founders with a one-click LinkedIn link.
  test('Company overview lists the founders, with a LinkedIn link that opens in a new tab', async ({ page }) => {
    await page.goto('/companies');
    await page.getByText('E2E Health Fixture Co').first().click();
    const row = page.getByTestId('company-founders-row');
    await expect(row).toBeVisible();
    await expect(row).toContainText('E2E Founder One, CEO');
    const link = row.getByRole('link', { name: 'E2E Founder One on LinkedIn' });
    await expect(link).toHaveAttribute('href', 'https://www.linkedin.com/in/e2e-founder-one');
    await expect(link).toHaveAttribute('target', '_blank');
  });

  test('a link in On this record opens the section it points at', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto('/companies');
    await page.getByText('E2E Health Fixture Co').first().click();
    await page.getByTestId('on-this-record').locator('summary').click();
    await page.getByTestId('on-this-record').getByRole('link', { name: 'AI analysis' }).click();
    await expect(page.getByRole('button', { name: 'Explain fit' })).toBeVisible();
  });
});

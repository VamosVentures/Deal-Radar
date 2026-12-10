import type { Page } from '@playwright/test';

/**
 * Open every collapsed section of an expanded company.
 *
 * Since 2026-12-09 (Andrew) an opened company shows only the fit score,
 * Team actions and Company overview; Thesis fit onward, Opportunity status
 * and On this record start collapsed. Specs that check what is inside
 * those sections open them first, the way a reviewer would.
 */
export async function expandCompanyDetail(page: Page): Promise<void> {
  await page.getByTestId('opportunity-status').first().waitFor({ state: 'attached' });
  await page.evaluate(() => {
    document.querySelectorAll('[data-testid="memo-section"], [data-testid="opportunity-status"], [data-testid="on-this-record"]').forEach((d) => { (d as HTMLDetailsElement).open = true; });
  });
}

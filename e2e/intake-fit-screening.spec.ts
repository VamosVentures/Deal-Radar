import { test, expect } from '@playwright/test';

/**
 * The intake review queue screens every company from a forwarded email or
 * uploaded file for fit (server/services/intakeScreening.ts). A batch is
 * submitted through the Claude.ai copy-paste route (no AI key in E2E) with a
 * reply shaped like Claude's: one clear fit, one excluded-sector company the
 * thesis rules catch, and one non-startup only Claude flags.
 */
const REPLY = {
  candidates: [
    {
      name: 'Sunbeam Health', oneLiner: 'AI that automates prior authorization for independent clinics.',
      vertical: 'health', verticalReason: 'Healthcare administration software.', stage: 'Pre-seed', city: 'Austin', state: 'TX',
      quote: 'AI that automates prior authorization for independent clinics.',
    },
    {
      name: 'Keyhaven', oneLiner: 'A proptech platform helping landlords and tenants manage leases.',
      vertical: 'fintech', verticalReason: 'Closest fit: rent collection payments.', city: 'Denver', state: 'CO',
    },
    {
      name: 'Pinecrest Ventures', oneLiner: 'An Albuquerque venture fund raising its Fund II.',
      vertical: 'fintech', verticalReason: 'Closest fit only.', city: 'Albuquerque', state: 'NM',
      fitConcerns: [{ concern: 'not-a-startup', evidence: "the Albuquerque fund that led Sunbeam's pre-seed", reason: 'An investor, not a startup.' }],
    },
  ],
};

test('poor fits are flagged with reasons, held out of Approve all, and discardable in one click', async ({ page }) => {
  const res = await page.request.post('/api/companies/import-email/batches', { data: { reply: JSON.stringify(REPLY) } });
  expect(res.ok()).toBe(true);

  await page.goto('/sources');
  const queue = page.getByTestId('email-intake-queue');
  await expect(queue).toBeVisible();
  const batch = queue.getByTestId('intake-batch').first();
  await expect(batch).toContainText('3 pending');
  await expect(batch).toContainText('2 possible poor fit');

  const flaggedGroup = batch.getByTestId('intake-flagged-group');
  await expect(flaggedGroup).toContainText('Possible poor fit · 2');
  await expect(flaggedGroup).toContainText('Keyhaven');
  await expect(flaggedGroup).toContainText('Excluded sector');
  await expect(flaggedGroup).toContainText('PropTech is a sector Vamos does not invest in.');
  await expect(flaggedGroup).toContainText('Pinecrest Ventures');
  await expect(flaggedGroup).toContainText('Not an investable startup');
  await expect(flaggedGroup).toContainText('(Claude)');
  await expect(flaggedGroup).not.toContainText('Sunbeam Health');
  await expect(flaggedGroup.getByRole('button', { name: 'Approve anyway' })).toHaveCount(2);

  await queue.screenshot({ path: test.info().outputPath('intake-fit-screening.png') });

  page.once('dialog', (d) => void d.accept());
  await batch.getByTestId('intake-discard-flagged').click();
  await expect(queue).toContainText('Discarded 2 possible poor fits');
  await expect(queue).toContainText('Discarded 2 possible poor fits: Pinecrest Ventures, Keyhaven.');
  await expect(batch.getByTestId('intake-flagged-group')).toHaveCount(0);
  await expect(batch).toContainText('1 pending');
  await expect(batch).toContainText('Sunbeam Health');
});

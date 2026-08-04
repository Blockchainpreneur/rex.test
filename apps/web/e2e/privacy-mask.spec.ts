// M5 gate: privacy mask (§6.1) — the eye masks balances APP-WIDE, persists.

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

test('privacy eye masks balance, 24h delta, and trade figures app-wide', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  const balance = page.getByTestId('total-balance');
  await expect(balance).toBeVisible();
  await expect(balance).toContainText('$'); // USD by default

  await page.getByTestId('privacy-eye').click();

  await expect(balance).toContainText('••••');
  await expect(balance).not.toContainText('$');
  await expect(page.getByTestId('delta-24h')).toContainText('••••');

  // app-wide: activity figures masked too
  await page.getByRole('button', { name: 'Activity' }).click();
  const card = page.getByTestId('trade-card').first();
  await expect(card).toBeVisible();
  await expect(card).toContainText('••••');
  await expect(card).not.toContainText('SOL'); // size hidden
  // the latency figure is not money — stays visible
  await expect(card).toContainText('matched 412 ms');

  // the sticky CLAIM bar is money too — masked like everything else
  // (default fixture has claimableSol 0.42)
  await expect(page.getByTestId('claim-bar')).toContainText('••••');
  await expect(page.getByTestId('claim-bar')).not.toContainText('0.42');

  // persisted across reload
  await page.reload();
  await expect(page.getByTestId('total-balance')).toContainText('••••');
});

test('tapping the balance toggles USD ↔ SOL (persisted)', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  const balance = page.getByTestId('total-balance');
  await expect(balance).toContainText('$');
  await balance.click();
  await expect(balance).toContainText('SOL');
  await page.reload();
  await expect(page.getByTestId('total-balance')).toContainText('SOL');
});

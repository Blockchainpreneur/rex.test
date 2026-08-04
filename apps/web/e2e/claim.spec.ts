// M5 gate: claim — sticky CLAIM bar above the tabs when accrued > 0 (§6.1):
// `CLAIM ◆ X SOL`. (The one-signature claim landing runs end-to-end in S2.)

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

test('claim bar shows CLAIM + amount when claimable > 0', async ({ page }) => {
  await mockApi(page, { vault: { claimableSol: 0.42 } });
  await page.goto('/');
  await connectBurner(page);

  const bar = page.getByTestId('claim-bar');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('CLAIM');
  await expect(bar).toContainText('0.42 SOL');
  await expect(bar).toBeEnabled();
});

test('claim bar is absent when claimable is 0', async ({ page }) => {
  await mockApi(page, { vault: { claimableSol: 0 } });
  await page.goto('/');
  await connectBurner(page);

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('claim-bar')).toHaveCount(0);
});

test('referrals sheet shows stats and the claim button', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  // action orbs live on the Wallet tab (user directive 2026-08-03)
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  await page.getByTestId('tile-referrals').click();
  await expect(page.getByTestId('referral-link')).toContainText('rex.fun/r/abcd1234');
  await expect(page.getByTestId('referral-claim')).toBeVisible();
  await expect(
    page.getByText("Earn 5% of your invitees' profits, forever, on-chain."),
  ).toBeVisible();
});

test('refer & earn banner on Home opens the referrals sheet', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await page.getByTestId('refer-banner').click();
  await expect(page.getByTestId('referral-link')).toContainText('rex.fun/r/abcd1234');
});

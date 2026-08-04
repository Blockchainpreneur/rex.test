// First-run flow (user directive 2026-08-03): no full-screen funding gate.
// A fresh wallet lands on the explorable Home; the deposit sheet auto-opens
// ONCE as a dismissible popup (X / backdrop / drag) with the deposit chips
// and the verbatim REX line.

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

const FRESH_VAULT = {
  exists: false,
  allocBySid: {},
  deployedBySid: {},
  lossCarryBySid: {},
  totalBalanceLamports: 0,
  freeSol: 0,
  claimableSol: 0,
};

test('guest mode shows the whole app before any wallet', async ({ page }) => {
  await mockApi(page, { vault: FRESH_VAULT });
  await page.goto('/');

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('total-balance')).toContainText('0.00');
  await expect(page.getByTestId('strategy-card-1').first()).toBeVisible();
  await expect(page.getByTestId('connect')).toBeVisible();
});

test('fresh wallet gets the deposit POPUP once — closable, app explorable', async ({ page }) => {
  await mockApi(page, { vault: FRESH_VAULT });
  await page.goto('/');
  await connectBurner(page);

  // deposit sheet auto-opens as a popup with chips + the verbatim REX line
  await expect(page.getByTestId('deposit-chip-5')).toBeVisible();
  for (const chip of ['1', '5', '10', 'max']) {
    await expect(page.getByTestId(`deposit-chip-${chip}`)).toBeVisible();
  }
  await expect(page.getByTestId('rex-line')).toHaveText(
    'Amounts over $750 are auto-secured in $REX',
  );
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();
  await page.getByTestId('deposit-chip-5').click();
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();

  // close with the X — the app stays fully explorable at zero balance
  await page.getByTestId('sheet-close').click();
  await expect(page.getByTestId('deposit-chip-5')).toHaveCount(0);
  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('asset-tile-1')).toBeVisible();

  // reopening is manual (Deposit orb), never forced again
  await page.getByTestId('tile-deposit').click();
  await expect(page.getByTestId('deposit-chip-5')).toBeVisible();
});

test('existing vault never sees the auto deposit popup', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('deposit-chip-5')).toHaveCount(0);
});

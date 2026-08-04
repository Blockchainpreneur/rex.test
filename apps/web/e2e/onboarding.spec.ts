// First-run flow (user directive 2026-08-03): no full-screen funding gate.
// A fresh wallet lands on the explorable Home; the deposit sheet auto-opens
// ONCE as a dismissible popup (X / backdrop / drag) with the deposit chips
// and the verbatim REX line. Home's protagonists are the leader strategies:
// PnL graphed across 1D/7D/30D/ALL, active by default, wallet never shown.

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
  await expect(page.getByTestId('leader-card-101')).toBeVisible();
  await expect(page.getByTestId('connect')).toBeVisible();
});

test('leader card: active by default, PnL windows graphed, wallet hidden', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');

  const card = page.getByTestId('leader-card-101');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('leader-active-101')).toHaveText(/Active/);

  // 30D is the default window; switching to 1D re-renders figure + chart
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+$62.2K');
  await card.getByTestId('leader-101-win-1D').click();
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+$4.4K');
  await card.getByTestId('leader-101-win-ALL').click();
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+$143.3K');

  // the tracked wallet address never reaches the page
  const html = await page.content();
  expect(/0x[0-9a-fA-F]{40}/.test(html)).toBe(false);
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
  await expect(page.getByTestId('leader-card-101')).toBeVisible();

  // reopening is manual (Fund CTA), never forced again
  await page.getByTestId('fund').click();
  await expect(page.getByTestId('deposit-chip-5')).toBeVisible();
});

test('existing vault never sees the auto deposit popup', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('deposit-chip-5')).toHaveCount(0);
});

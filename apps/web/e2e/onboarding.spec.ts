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
  // Fund is the ONE CTA — no standalone connect bar (user directive)
  await expect(page.getByTestId('fund')).toBeVisible();
  await expect(page.getByText('Connect wallet', { exact: true })).toHaveCount(0);

  // refer & earn banner tops the page: $10 + 5% of profits per funded invite
  const banner = page.getByTestId('refer-banner');
  await expect(banner).toBeVisible();
  // referral value prop: only the BACKED 5% share (PRD §6.4) — the unbacked
  // "$10 per friend" bounty was removed in the 2026-08-05 audit round
  await expect(banner).toContainText('5%');
  await expect(banner).not.toContainText('$10');
});

test('leader card: active by default, PnL windows graphed, wallet hidden', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');

  const card = page.getByTestId('leader-card-101');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('leader-active-101')).toHaveText(/Active/);

  // % is the headline; dollars stay small. 30D is the default window.
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+42.5%');
  await expect(card.getByTestId('leader-usd-101')).toHaveText('+$62.2K USD');
  await card.getByTestId('leader-101-win-1D').click();
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+2.9%');
  await card.getByTestId('leader-101-win-ALL').click();
  await expect(card.getByTestId('leader-pnl-101')).toHaveText('+279%');

  // best-win pill removed (user directive 2026-08-03)
  await expect(card.getByTestId('leader-bestwin-101')).toHaveCount(0);

  // the tracked wallet address never reaches the page
  const html = await page.content();
  expect(/0x[0-9a-fA-F]{40}/.test(html)).toBe(false);
});

test('fresh wallet gets the deposit POPUP once — closable, app explorable', async ({ page }) => {
  await mockApi(page, { vault: FRESH_VAULT });
  await page.goto('/');
  await connectBurner(page);

  // deposit sheet auto-opens as a popup with tiny chips + custom amount +
  // the verbatim REX line (no funding minimums — user directive 2026-08-03)
  await expect(page.getByTestId('deposit-chip-1')).toBeVisible();
  for (const chip of ['0.1', '0.5', '1', 'max']) {
    await expect(page.getByTestId(`deposit-chip-${chip}`)).toBeVisible();
  }
  await expect(page.getByTestId('rex-line')).toHaveText(
    'Auto-split: 50% secured in $REX · 50% USDC to live strategies',
  );
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();
  await page.getByTestId('deposit-chip-1').click();
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();

  // free-form amount accepts arbitrarily small deposits
  await page.getByTestId('deposit-custom').fill('0.06');
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();
  await page.getByTestId('deposit-custom').fill('');
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();

  // amounts beyond the wallet balance disable submit with a visible reason
  // (mocked RPC reports 5 SOL; fee buffer keeps max just under it)
  await page.getByTestId('deposit-custom').fill('999');
  await expect(page.getByTestId('deposit-over-max')).toBeVisible();
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();
  await page.getByTestId('deposit-custom').fill('1');
  await expect(page.getByTestId('deposit-over-max')).toHaveCount(0);
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();

  // close with the X — the app stays fully explorable at zero balance
  await page.getByTestId('sheet-close').click();
  await expect(page.getByTestId('deposit-chip-1')).toHaveCount(0);
  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('leader-card-101')).toBeVisible();

  // reopening is manual (Fund CTA), never forced again
  await page.getByTestId('fund').click();
  await expect(page.getByTestId('deposit-chip-1')).toBeVisible();
});

test('existing vault never sees the auto deposit popup', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('deposit-chip-1')).toHaveCount(0);
});

test('wallet tab shows the USDC strategy pool (§2.4b)', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  const pool = page.getByTestId('hl-pool');
  await expect(pool).toBeVisible();
  await expect(pool).toContainText('Strategy pool · USDC');
  await expect(pool).toContainText('$508.20'); // shared-balance equity
  await expect(pool).toContainText('$312.40'); // free margin
  await expect(pool).toContainText('-$4.40'); // unrealized
  await expect(pool).toContainText('+$12.60'); // realized
});

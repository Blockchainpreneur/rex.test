// M6 fund surface (PRD-MAINNET §6.1): dual balances rendered as SEPARATE
// cards (never combined), deposit address + dynamic cap + verbatim split
// line, deposit pipeline states, and the withdraw-all-in-$REX queue flow.

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

const SPLIT_LINE = 'Auto-split: 50% secured in $REX · 50% USDC to live strategies';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('rex-fund-mode', '1'));
});

test('dual balances are separate; address, cap and split line render', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();

  const panel = page.getByTestId('fund-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('fund-trading')).toContainText('$150');
  // $REX card leads with the REAL token quantity (what lands in Phantom),
  // USD is the secondary ≈ line (§6.1 exact reading, user thinks in REX).
  await expect(page.getByTestId('fund-rex-amount')).toContainText('1M REX');
  await expect(page.getByTestId('fund-rex')).toContainText('$200');
  // §6.1: no combined figure anywhere in the panel ($350 must not exist)
  await expect(panel).not.toContainText('350');
  await expect(page.getByTestId('fund-pending')).toContainText('1 deposit');
  await expect(page.getByTestId('fund-cap')).toContainText('$320');
  await expect(panel).toContainText(SPLIT_LINE);
  // pipeline row shows BOTH legs honestly
  await expect(page.getByTestId('fund-deposits')).toContainText('$REX secured');
  await expect(page.getByTestId('fund-deposits')).toContainText('Bridging');
});

test('withdraw queues via POST and surfaces transparent progress states', async ({ page }) => {
  let posted = 0;
  await mockApi(page, { onFundWithdraw: () => void (posted += 1), fundWithdrew: true });
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();

  const btn = page.getByTestId('fund-withdraw');
  await expect(btn).toBeEnabled();
  await expect(btn).toContainText('paid in $REX');
  await btn.click();
  await expect.poll(() => posted).toBe(1);
  await expect(page.getByTestId('fund-withdrawals')).toContainText('Converting to $REX');
});

test('empty account disables withdraw instead of failing later', async ({ page }) => {
  await mockApi(page, { fundBalances: { tradingUsd: 0, rexUnits: '0', rexUsd: 0, pendingDeposits: 0 } });
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  await expect(page.getByTestId('fund-withdraw')).toBeDisabled();
});

// The Home hero must read the mainnet fund, NOT the devnet vault (~0). User
// directive 2026-08-11: the headline is the TOTAL of all resources — held-in-$REX
// ($200) PLUS delegated-to-copy ($150) = $350 — with the two components still
// shown SEPARATELY beneath (so a $REX dip never reads as a strategy loss; the
// total is a portfolio sum, never a combined PnL — §6.1's reasoning preserved).
test('home hero shows TOTAL resources ($REX + Copy) with the breakdown beneath', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page); // lands on Home
  // hero = TOTAL: $REX value ($200) + Copy/Trading ($150) = $350
  await expect(page.getByTestId('total-balance')).toContainText('$350');
  // the two components remain surfaced apart from each other
  await expect(page.getByTestId('strategy-bal')).toContainText('$200'); // In $REX (USD)
  await expect(page.getByTestId('home-rex-amount')).toContainText('1M REX'); // token qty still shown
  await expect(page.getByTestId('available-bal')).toContainText('$150'); // In Copy
  await expect(page.getByTestId('fund-pending-home')).toContainText('1 deposit');
  // the devnet 24h delta is meaningless here and must be gone
  await expect(page.getByTestId('delta-24h')).toHaveCount(0);
});

// A custodial mainnet user has no program vault; the API's /vault reads the
// chain over its Solana RPC and 500s when that RPC is throttled/unavailable.
// That must NEVER blank the whole app as "Connection lost" — the fund surface
// reads the ledger, not that RPC, so it has to keep working.
test('a /vault failure does not blank the app in fund mode (Connection lost decoupled)', async ({ page }) => {
  await mockApi(page);
  // simulate the throttled-mainnet-RPC 500 on the devnet vault route
  await page.route('**/vault/**', (route) => route.fulfill({ status: 500, json: { error: 'rpc throttled' } }));
  await page.goto('/');
  await connectBurner(page); // connect → owner set → /vault now 500s
  // the app still renders; the fund surface is reachable
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  await expect(page.getByTestId('fund-panel')).toBeVisible();
  await expect(page.getByText('Connection lost')).toHaveCount(0);
  // and the mainnet balances still load from the fund endpoints
  await expect(page.getByTestId('fund-trading')).toContainText('$150');
});

// Custodial deposit must be a CONNECTED-WALLET signed transfer (Phantom
// approves), NOT a raw address to copy. The amount UI + "Deposit with Phantom"
// button lead; the raw address is a fallback behind a toggle.
test('custodial deposit is a Phantom-signed transfer, address is only a fallback', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);
  await page.getByTestId('fund').click(); // open the deposit sheet
  await expect(page.getByTestId('deposit-chip-1')).toBeVisible();
  await expect(page.getByTestId('deposit-submit')).toContainText('Deposit with Phantom');
  // the raw address is NOT shown by default (no manual copy-paste UX)
  await expect(page.getByTestId('custodial-deposit-address')).toHaveCount(0);
  // it's available as a fallback behind the toggle
  await page.getByTestId('deposit-manual-toggle').click();
  await expect(page.getByTestId('custodial-deposit-address')).toBeVisible();
});

// Below the server minimum (minDepositSol from /fund/address) the transfer
// would land on-chain but PARK unprocessed server-side — the sheet must refuse
// to sign it and say why, never promise "credited automatically".
test('custodial deposit blocks amounts below the server minimum', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);
  await page.getByTestId('fund').click();
  await expect(page.getByTestId('deposit-chip-1')).toBeVisible();
  // passive hint shows the minimum up front
  await expect(page.getByTestId('deposit-min-hint')).toContainText('0.008');
  await page.getByTestId('deposit-custom').fill('0.005');
  await expect(page.getByTestId('deposit-below-min')).toContainText('0.008');
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();
  // at/above the minimum it clears and the button re-enables
  await page.getByTestId('deposit-custom').fill('0.05');
  await expect(page.getByTestId('deposit-below-min')).toHaveCount(0);
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();
});

// The Home/Wallet withdraw orb must route to the custodial (server-signed,
// paid-in-$REX) flow in fund mode — NOT the devnet `withdraw_rex` program tx.
test('withdraw orb uses the custodial POST flow in fund mode', async ({ page }) => {
  let posted = 0;
  await mockApi(page, { onFundWithdraw: () => void (posted += 1), fundWithdrew: true });
  await page.route('**/tx/prepare', async (route) =>
    // a custodial withdraw must never hit tx/prepare; fail loudly if it does
    route.fulfill({ status: 500, json: { error: 'devnet-withdraw-must-not-run' } }),
  );
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await expect(page.getByTestId('cwd-rex')).toContainText('1M REX');
  const submit = page.getByTestId('withdraw-submit');
  await expect(submit).toContainText('paid in $REX');
  await submit.click();
  await expect.poll(() => posted).toBe(1);
});

// §6.1 v2 (2026-08-12): a sub-$5 trade half waits in the deposit buffer — it
// is the user's money and must be VISIBLE (an invisible buffer read as "half
// my deposit vanished"). Trading card + Home total both count it.
test('buffered trade half is visible and counted in every total', async ({ page }) => {
  await mockApi(page, {
    fundBalances: { tradingUsd: 5.63, rexUnits: '22664148039', rexAmount: 22664.148039, rexUsd: 3.86, bufferedUsd: 4.35, pendingDeposits: 0 },
  });
  await page.goto('/');
  await connectBurner(page);
  // Home hero: In Copy = trading + buffered ($9.98), with the deploying line
  await expect(page.getByTestId('available-bal')).toContainText('$9.98');
  await expect(page.getByTestId('home-buffered')).toContainText('$4.35 deploying');
  // Wallet panel: Trading card sums it too and names it honestly
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  await expect(page.getByTestId('fund-trading')).toContainText('$9.98');
  await expect(page.getByTestId('fund-buffered')).toContainText('$4.35 deploying to strategies');
});

// §6.1 v2: the Strategy screen is the ONE live copy strategy — the fund's
// real positions + fills in real time, always on, with NO activation control.
test('strategy screen shows the single live copy with real positions and fills', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Strategies' }).click();

  await expect(page.getByTestId('copy-strategy')).toBeVisible();
  await expect(page.getByTestId('copy-status')).toContainText('Live · Auto');
  await expect(page.getByTestId('copy-equity')).toContainText('$122.08');
  await expect(page.getByTestId('copy-auto-note')).toContainText('runs by itself');
  // real positions, per-position characteristics
  await expect(page.getByTestId('copy-pos-HYPE')).toContainText('HYPE');
  await expect(page.getByTestId('copy-pos-HYPE')).toContainText('short');
  await expect(page.getByTestId('copy-pos-HYPE')).toContainText('Size 7.52');
  await expect(page.getByTestId('copy-pos-HYPE')).toContainText('Entry 54.57');
  await expect(page.getByTestId('copy-pos-ZEC')).toContainText('ZEC');
  // real fills
  await expect(page.getByTestId('copy-fill').first()).toContainText('HYPE');
  await expect(page.getByTestId('copy-fill').first()).toContainText('7.17 @ 54.724');
  // NO activation control exists anywhere on the screen
  await expect(page.getByRole('button', { name: /activate|subscribe/i })).toHaveCount(0);
  // no EVM address ever renders (leader redaction, client-side check)
  await expect(page.locator('body')).not.toContainText(/0x[0-9a-fA-F]{40}/);
});

// Honest degradation: HL feed down → "Reconnecting…", never fake zeros.
test('strategy screen degrades honestly when the feed is down', async ({ page }) => {
  await mockApi(page, { fundStrategy: { live: false, equityUsd: 0, positions: [], fills: [] } });
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Strategies' }).click();
  await expect(page.getByTestId('copy-status')).toContainText('Reconnecting');
  await expect(page.getByTestId('copy-no-positions')).toBeVisible();
});

// §6.1 v2: copy is AUTOMATIC — Home never shows an "Activate copy-trading"
// step in fund mode; it shows the ONE always-on strategy instead.
test('home shows the single auto strategy, never an activation CTA', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);
  await expect(page.getByTestId('home-copy-strategy')).toBeVisible();
  await expect(page.getByTestId('home-copy-strategy')).toContainText('Live · Auto');
  await expect(page.getByTestId('activate-copy-cta')).toHaveCount(0);
  // tapping it lands on the live book
  await page.getByTestId('home-copy-strategy').click();
  await expect(page.getByTestId('copy-strategy')).toBeVisible();
});

// M5 gate: onboarding (§6.6) — 4-tap flow UI. Deposit chips 1/5/10/Max, the
// verbatim REX line, and the §1.4 fee line above the toggle on the allocate
// step. (Signature landing is covered end-to-end by S1/S2 on the devnet stack.)

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

test('fresh wallet lands on onboarding with deposit chips and the REX line', async ({ page }) => {
  await mockApi(page, { vault: { exists: false, allocBySid: {}, deployedBySid: {}, lossCarryBySid: {}, totalBalanceLamports: 0, freeSol: 0, claimableSol: 0 } });
  await page.goto('/');

  // guest mode first: the whole app is browsable with zero balance and live
  // strategy data (user directive 2026-08-03)
  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('total-balance')).toContainText('0.00');
  await expect(page.getByTestId('strategy-card-1').first()).toBeVisible();
  await expect(page.getByTestId('connect')).toBeVisible();

  await connectBurner(page);

  await expect(page.getByTestId('onboarding')).toBeVisible();
  await expect(page.getByText('Deposit SOL to start copying')).toBeVisible();
  for (const chip of ['1', '5', '10', 'max']) {
    await expect(page.getByTestId(`deposit-chip-${chip}`)).toBeVisible();
  }
  // §6.6 line, verbatim — the only in-app REX explanation
  await expect(page.getByTestId('rex-line')).toHaveText(
    'Amounts over $750 are auto-secured in $REX',
  );

  // deposit disabled until an amount is chosen
  await expect(page.getByTestId('deposit-submit')).toBeDisabled();
  await page.getByTestId('deposit-chip-5').click();
  await expect(page.getByTestId('deposit-submit')).toBeEnabled();
});

test('existing vault skips onboarding straight to Home', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await expect(page.getByTestId('total-balance')).toBeVisible();
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  // tiles ×4 (§6.1)
  for (const tile of ['deposit', 'withdraw', 'referrals', 'history']) {
    await expect(page.getByTestId(`tile-${tile}`)).toBeVisible();
  }
});

test('fee line §1.4 is verbatim on the allocate surface (strategy sheet)', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await connectBurner(page);

  await page.getByRole('button', { name: 'Momentum details' }).click();
  await expect(page.getByTestId('fee-line')).toHaveText(
    'Variable performance fee on profits — you never pay on losses.',
  );
});

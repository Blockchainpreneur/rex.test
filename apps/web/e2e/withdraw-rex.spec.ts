// Withdraw-in-$REX sheet (PRD §2.4c): max comes from withdrawableLamports,
// the client sends ONLY the total value as kind `withdraw_rex` {lamports},
// and the sheet states the $REX payout with no fee percentages anywhere.

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi, vaultFixture } from './helpers';

test('withdraw sheet pays out in $REX and sends only the total value', async ({ page }) => {
  let prepared: { kind?: string; params?: Record<string, unknown> } | null = null;
  await mockApi(page, {
    vault: vaultFixture({ withdrawableLamports: 1_250_000_000 }),
  });
  await page.route('**/tx/prepare', async (route) => {
    prepared = route.request().postDataJSON() as typeof prepared;
    return route.fulfill({ status: 400, json: { error: 'mocked-stop' } });
  });
  await page.goto('/');
  await connectBurner(page);
  await page.getByRole('button', { name: 'Withdraw' }).click();

  // $REX payout is stated; withdrawable cap comes from withdrawableLamports.
  await expect(page.getByTestId('rex-note')).toContainText('$REX');
  await expect(page.getByText('1.250 SOL')).toBeVisible();

  // Max → submit sends kind withdraw_rex with ONLY the total lamports value.
  await page.getByRole('button', { name: 'Max' }).click();
  await expect(page.getByTestId('withdraw-amount')).toHaveValue('1.250');
  await page.getByTestId('withdraw-submit').click();
  await expect(page.getByText(/mocked-stop/)).toBeVisible();
  const sent = prepared as { kind?: string; params?: Record<string, unknown> } | null;
  expect(sent?.kind).toBe('withdraw_rex');
  expect(sent?.params?.lamports).toBe(1_250_000_000);
  expect(sent?.params?.rexQty).toBeUndefined(); // sizing is server-side (A9)

  // Over-max blocks the submit.
  await page.getByTestId('withdraw-amount').fill('9');
  await expect(page.getByTestId('withdraw-submit')).toBeDisabled();
});

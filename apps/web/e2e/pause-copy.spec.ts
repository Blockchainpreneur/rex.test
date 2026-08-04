// M5 gate: pause copy (A5) — toggling a subscribed strategy OFF shows the
// verbatim line "Pausing stops new entries; exits keep mirroring" before any
// transaction. Toggle-off maps to `unsubscribe` (no softer pause in v1).

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

test('toggle-off on a subscribed card shows the A5 copy, cancellable', async ({ page }) => {
  await mockApi(page); // vault fixture is subscribed to sid 1
  await page.goto('/');
  await connectBurner(page);

  // devnet strategy cards live on the Strategies tab (Home shows leaders)
  await page.getByRole('button', { name: 'Strategies' }).click();
  const card = page.getByTestId('strategy-card-1').first();
  await expect(card).toBeVisible();

  const toggle = card.getByRole('switch', { name: 'Copy Momentum' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();

  await expect(card.getByTestId('pause-copy')).toHaveText(
    'Pausing stops new entries; exits keep mirroring',
  );
  await expect(card.getByTestId('confirm-unsubscribe')).toBeVisible();

  // cancel keeps the subscription on
  await card.getByRole('button', { name: 'Keep copying' }).click();
  await expect(card.getByTestId('pause-copy')).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
});

test('unsubscribe disclosure in the sheet mentions automatic exit and loss-credit forfeit', async ({ page }) => {
  await mockApi(page, { vault: { lossCarryBySid: { '1': 100_000_000 } } }); // 0.1 SOL carry
  await page.goto('/');
  await connectBurner(page);

  await page.getByRole('button', { name: 'Strategies' }).click();
  await page.getByRole('button', { name: 'Momentum details' }).click();
  await expect(page.getByTestId('unsubscribe')).toBeVisible();
  await expect(page.getByText(/exits all positions automatically/)).toBeVisible();
  await expect(page.getByText(/forfeits your loss credit \(0\.100 SOL\)/)).toBeVisible();
  await expect(page.getByTestId('loss-credit')).toContainText('Loss credit: 0.100 SOL');
});

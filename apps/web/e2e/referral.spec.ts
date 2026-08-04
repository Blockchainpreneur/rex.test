// M5 gate: referred onboarding (§6.4) — /r/{code} sets the rex_ref cookie,
// redirects to /, mirrors into localStorage, and first wallet connect POSTs
// /referrals/bind with the stored code (server-authoritative, non-fatal).

import { expect, test } from '@playwright/test';
import { connectBurner, mockApi } from './helpers';

const CODE = 'e2ecode11'; // base58-safe

test('/r/{code} sets cookie, redirects home, mirrors to localStorage', async ({ page, context }) => {
  await mockApi(page);
  await page.goto(`/r/${CODE}`);

  await expect(page).toHaveURL('http://localhost:3000/');
  const cookies = await context.cookies('http://localhost:3000');
  expect(cookies.find((c) => c.name === 'rex_ref')?.value).toBe(CODE);

  // client mirror happens once the app hydrates
  await expect(page.getByTestId('connect')).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => localStorage.getItem('rex_ref')))
    .toBe(CODE);
});

test('non-base58 characters are stripped from the code', async ({ page, context }) => {
  await mockApi(page);
  await page.goto('/r/ab%3Ccd0OIl'); // <, 0, O, I, l are not base58
  await expect(page).toHaveURL('http://localhost:3000/');
  const cookies = await context.cookies('http://localhost:3000');
  expect(cookies.find((c) => c.name === 'rex_ref')?.value).toBe('abcd');
});

test('first wallet connect binds the stored referral code', async ({ page }) => {
  let bind: { wallet: string; code: string } | null = null;
  await mockApi(page, {
    vault: { exists: false, allocBySid: {}, deployedBySid: {}, lossCarryBySid: {}, freeSol: 0, totalBalanceLamports: 0, claimableSol: 0 },
    onBind: (b) => {
      bind = b;
    },
  });

  await page.goto(`/r/${CODE}`);
  await expect(page.getByTestId('connect')).toBeVisible();
  await connectBurner(page);
  // fresh wallet now lands on the explorable Home with the deposit popup
  await expect(page.getByTestId('deposit-chip-5')).toBeVisible();

  await expect.poll(() => bind).not.toBeNull();
  expect(bind!.code).toBe(CODE);
  expect(bind!.wallet.length).toBeGreaterThan(30); // the burner pubkey
});

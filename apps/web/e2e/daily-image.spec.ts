// M5 gate: daily share image fires ONCE only (§6.5, S8). In headless Chromium
// navigator.share is unavailable, so the delivery chain falls through to the
// <a download> path — asserted via Playwright's download event.

import { expect, test, type Page } from '@playwright/test';
import { connectBurner, mockApi, tradeFixture } from './helpers';

function todayKey(): string {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `rex_share_${now.getFullYear()}${m}${d}`;
}

async function noDownloadWithin(page: Page, ms: number): Promise<boolean> {
  const winner = await Promise.race([
    page.waitForEvent('download', { timeout: ms }).then(() => 'download' as const).catch(() => 'timeout' as const),
  ]);
  return winner === 'timeout';
}

test('fires once on first pointerdown, sets the day key, never re-fires', async ({ page }) => {
  await mockApi(page, { trades: [tradeFixture({ pnlPct: 18.5 })] }); // winner today
  await page.goto('/');
  await connectBurner(page);

  // wait for activity to be loaded before the qualifying tap
  await expect(page.getByTestId('trade-card').first()).toBeVisible();

  const downloadP = page.waitForEvent('download');
  await page.getByText('Recent trades').click(); // any pointerdown
  const download = await downloadP;
  expect(download.suggestedFilename()).toBe('rex-daily.png');

  await expect
    .poll(async () => page.evaluate((k) => localStorage.getItem(k), todayKey()))
    .toBe('1');

  // second tap the same session: nothing
  expect(await noDownloadWithin(page, 1_500)).toBe(true);

  // new session same day: key persists, still nothing
  await page.reload();
  await expect(page.getByTestId('trade-card').first()).toBeVisible();
  await page.getByText('Recent trades').click();
  expect(await noDownloadWithin(page, 1_500)).toBe(true);
});

test('does not fire when today has no positive completed trade', async ({ page }) => {
  await mockApi(page, { trades: [tradeFixture({ pnlPct: -4.2 })] });
  await page.goto('/');
  await connectBurner(page);
  await expect(page.getByTestId('trade-card').first()).toBeVisible();

  await page.getByText('Recent trades').click();
  expect(await noDownloadWithin(page, 1_500)).toBe(true);
  expect(await page.evaluate((k) => localStorage.getItem(k), todayKey())).toBeNull();
});

test('setting Daily share card OFF blocks the image', async ({ page }) => {
  await mockApi(page, { trades: [tradeFixture({ pnlPct: 12 })] });
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('rex_share_enabled', '0'));
  await page.reload();
  await connectBurner(page);
  await expect(page.getByTestId('trade-card').first()).toBeVisible();

  await page.getByText('Recent trades').click();
  expect(await noDownloadWithin(page, 1_500)).toBe(true);
  // key never burned — re-enabling the same day can still fire (unit-tested)
  expect(await page.evaluate((k) => localStorage.getItem(k), todayKey())).toBeNull();
});

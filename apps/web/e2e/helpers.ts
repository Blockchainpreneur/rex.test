// Shared Playwright helpers — deterministic API mocks over the frozen
// INTERFACES §6 shapes so UI behavior specs run against `pnpm dev` alone.
// Full end-to-end (real API + program) runs on the devnet boot stack via the
// S1–S14 scenario matrix (§10.6); these specs pin the M5 UI behaviors.

import { expect, type Page } from '@playwright/test';

export const API = 'http://localhost:4100';

export interface Trade {
  id: number;
  mint: string;
  symbol: string;
  strategyName: string;
  entryTs: number;
  exitTs: number;
  durationS: number;
  pnlPct: number;
  sizeSol: number;
  matchedMs: number;
  sigEntry: string;
  sigExit: string;
}

export function tradeFixture(over: Partial<Trade> = {}): Trade {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: 1,
    mint: 'M1nt1111111111111111111111111111111111111111',
    symbol: 'WIF',
    strategyName: 'Momentum',
    entryTs: now - 8_040,
    exitTs: now - 120,
    durationS: 7_920,
    pnlPct: 31.2,
    sizeSol: 0.5,
    matchedMs: 412,
    sigEntry: 'sigEntry1111',
    sigExit: 'sigExit1111',
    ...over,
  };
}

export function strategyFixture(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'Momentum',
    riskBand: 0,
    roi7d: 12.4,
    winRate: 62,
    capacityPct: 40,
    active: true,
    accepting: true,
    spark: [0, 0.4, 0.3, 0.9, 1.4, 1.2, 1.8],
    spark30: Array.from({ length: 30 }, (_, i) => Math.sin(i / 5) * 0.4 + i * 0.06),
    lastTrades: [tradeFixture()],
    ...over,
  };
}

export function vaultFixture(over: Record<string, unknown> = {}) {
  return {
    exists: true,
    owner: 'mock',
    pda: 'mockPda',
    freeSol: 2.5,
    allocBySid: { '1': 1_000_000_000 }, // lamports (units decision)
    deployedBySid: { '1': 400_000_000 },
    lossCarryBySid: { '1': 0 },
    realizedPnlSol: 0.31,
    totalBalanceLamports: 5_000_000_000,
    claimableSol: 0.42,
    referredBy: false,
    ...over,
  };
}

export function leaderFixture(over: Record<string, unknown> = {}) {
  const ramp = (n: number, scale: number) =>
    Array.from({ length: n }, (_, i) => Math.sin(i / 4) * scale * 0.2 + i * scale);
  return {
    id: 101,
    name: 'Vector',
    icon: 'zap',
    desc: 'Momentum — rides directional expansion with trailing exits',
    active: true,
    pnl: { d1: 4_439, d7: 18_204, d30: 62_210, all: 143_305 },
    series: { d1: ramp(24, 180), d7: ramp(28, 650), d30: ramp(30, 2_100), all: ramp(60, 2_400) },
    bestWins: [
      { coin: 'HYPE', pnlUsd: 12_400, ts: Math.floor(Date.now() / 1000) - 86_400 },
      { coin: 'ETH', pnlUsd: 8_100, ts: Math.floor(Date.now() / 1000) - 172_800 },
    ],
    ...over,
  };
}

export function referralsFixture(over: Record<string, unknown> = {}) {
  return {
    code: 'abcd1234',
    url: 'https://rex.fun/r/abcd1234',
    invited: 3,
    active: 2,
    lifetimeSol: 1.2,
    claimableSol: 0.42,
    ...over,
  };
}

export interface MockOpts {
  vault?: Record<string, unknown>;
  strategies?: Record<string, unknown>[];
  leaders?: Record<string, unknown>[];
  trades?: Trade[];
  referrals?: Record<string, unknown>;
  onBind?: (body: { wallet: string; code: string }) => void;
}

export async function mockApi(page: Page, opts: MockOpts = {}) {
  await page.route(`${API}/**`, async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === '/strategies') {
      return route.fulfill({ json: opts.strategies ?? [strategyFixture()] });
    }
    if (p === '/leaders') {
      return route.fulfill({ json: opts.leaders ?? [leaderFixture()] });
    }
    if (p === '/referrals/bind') {
      opts.onBind?.(route.request().postDataJSON() as { wallet: string; code: string });
      return route.fulfill({ json: { ok: true } });
    }
    if (p.startsWith('/vault/')) {
      const owner = p.split('/')[2];
      return route.fulfill({ json: { ...vaultFixture(), owner, ...opts.vault } });
    }
    if (p.startsWith('/activity/')) {
      return route.fulfill({
        json: { items: opts.trades ?? [tradeFixture()], nextCursor: null },
      });
    }
    if (p.startsWith('/referrals/')) {
      return route.fulfill({ json: { ...referralsFixture(), ...opts.referrals } });
    }
    if (p === '/tx/prepare') {
      // UI specs never land transactions; return an error so flows surface it.
      return route.fulfill({ status: 400, json: { error: 'mocked' } });
    }
    return route.fulfill({ status: 404, json: { error: 'unmocked path ' + p } });
  });
}

/** Connect the devnet UnsafeBurner wallet through the wallet-adapter modal.
 *  The adapter may autoConnect before we get to click — in that case the
 *  connect button never renders and there is nothing to do. */
export async function connectBurner(page: Page) {
  const connect = page.getByTestId('connect');
  try {
    await connect.waitFor({ state: 'visible', timeout: 8_000 });
  } catch {
    // No connect button after 8 s: either autoConnect already landed (fine)
    // or the button regressed (must fail). Confirm the connected state
    // positively instead of assuming.
    await expect(connect).toHaveCount(0);
    await expect(
      page.getByTestId('total-balance').or(page.getByTestId('onboarding')).first(),
    ).toBeVisible({ timeout: 2_000 });
    return;
  }
  await connect.click();
  await page.getByRole('button', { name: /Burner Wallet/i }).click();
}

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
    strategyName: 'Vector',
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
    name: 'Vector',
    leaderId: 101,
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
    withdrawableLamports: 3_100_000_000, // free 2.5 + converted value 0.6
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
    pnlPct: { d1: 2.9, d7: 11.2, d30: 42.5, all: 279 },
    series: { d1: ramp(24, 180), d7: ramp(28, 650), d30: ramp(30, 2_100), all: ramp(60, 2_400) },
    bestWins: [
      { coin: 'HYPE', side: 'Long', pnlUsd: 12_400, pnlPct: 22.7, ts: Math.floor(Date.now() / 1000) - 86_400 },
      { coin: 'ETH', side: 'Short', pnlUsd: 8_100, pnlPct: 14.0, ts: Math.floor(Date.now() / 1000) - 172_800 },
    ],
    ...over,
  };
}

export function hlFixture(over: Record<string, unknown> = {}) {
  return {
    funded: true,
    usdcFree: 312.4,
    equityUsd: 508.2,
    creditedUsd: 500,
    realizedUsd: 12.6,
    unrealizedUsd: -4.4,
    perLeader: [
      { leaderId: 101, openNotionalUsd: 120.5, unrealizedUsd: -4.4, copies: 6 },
      { leaderId: 103, openNotionalUsd: 75.3, unrealizedUsd: 0, copies: 2 },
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
  hl?: Record<string, unknown>;
  trades?: Trade[];
  referrals?: Record<string, unknown>;
  onBind?: (body: { wallet: string; code: string }) => void;
  fundBalances?: Record<string, unknown>;
  fundStrategy?: Record<string, unknown>;
  fundWithdrew?: boolean;
  onFundWithdraw?: () => void;
}

export async function mockApi(page: Page, opts: MockOpts = {}) {
  // Deterministic Solana RPC: the deposit sheet reads the wallet balance for
  // its over-max guard — never let specs depend on live devnet (or a 0-SOL
  // burner disabling submit). getBalance → 5 SOL, everything else → benign.
  await page.route('**/api.devnet.solana.com/**', async (route) => {
    const body = route.request().postDataJSON() as { id?: number; method?: string } | null;
    if (body?.method === 'getBalance') {
      return route.fulfill({
        json: { jsonrpc: '2.0', id: body.id ?? 1, result: { context: { slot: 1 }, value: 5_000_000_000 } },
      });
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id: body?.id ?? 1, result: null } });
  });
  await page.route(`${API}/**`, async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === '/strategies') {
      return route.fulfill({ json: opts.strategies ?? [strategyFixture()] });
    }
    if (p === '/leaders') {
      return route.fulfill({ json: opts.leaders ?? [leaderFixture()] });
    }
    if (p.startsWith('/hl/')) {
      return route.fulfill({ json: { ...hlFixture(), ...opts.hl } });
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
    // M6 fund surface (PRD-MAINNET §6.1) — enabled per-spec via localStorage
    // 'rex-fund-mode'; withdraw POST is observable through opts.onFundWithdraw.
    if (p.startsWith('/fund/address/')) {
      return route.fulfill({
        json: { depositAddress: 'HDAddr1111111111111111111111111111111111111', accepts: ['SOL'], depositCapUsd: 320, minDepositSol: 0.008 },
      });
    }
    if (p.startsWith('/fund/balances/')) {
      return route.fulfill({
        json: { tradingUsd: 150, rexUnits: '1000000000000', rexAmount: 1_000_000, rexUsd: 200, bufferedUsd: 0, pendingDeposits: 1, ...opts.fundBalances },
      });
    }
    if (p === '/fund/strategy') {
      return route.fulfill({
        json: {
          name: 'REX Quant Copy',
          autopilot: true,
          live: true,
          equityUsd: 122.08,
          positions: [
            { coin: 'HYPE', side: 'short', size: 7.52, entryPx: 54.57, markPx: 54.4, unrealizedUsd: 1.28 },
            { coin: 'ZEC', side: 'short', size: 0.07, entryPx: 483.61, markPx: 480.2, unrealizedUsd: 0.24 },
          ],
          fills: [
            { coin: 'HYPE', side: 'sell', size: 7.17, px: 54.724, timeMs: 1786515073145 },
          ],
          ...opts.fundStrategy,
        },
      });
    }
    if (p.startsWith('/fund/deposits/')) {
      return route.fulfill({
        json: [{ sig: 'FDEP1sig', mint: 'So1', amountRaw: '150000000', tradeLeg: 'BRIDGING_CCTP', rexLeg: 'REX_SETTLED', at: 1 }],
      });
    }
    if (p.startsWith('/fund/withdrawals/')) {
      return route.fulfill({
        json: opts.fundWithdrew ? [{ id: 'wd_test01', state: 'CONVERTING', amount_usd: null, created_at_ms: 2 }] : [],
      });
    }
    if (p.startsWith('/fund/withdraw/')) {
      opts.onFundWithdraw?.();
      return route.fulfill({ json: { withdrawalId: 'wd_test01' } });
    }
    if (p === '/tx/prepare') {
      // Contract enforcement (regression: UI sent `lamports` where the API
      // demands `allocation` and every subscribe died with a generic error):
      // reject with the REAL api error when the param name is wrong.
      const body = route.request().postDataJSON() as {
        kind?: string;
        params?: Record<string, unknown>;
      };
      if (
        (body.kind === 'subscribe' ||
          body.kind === 'set_allocation' ||
          body.kind === 'unsubscribe') &&
        body.params?.sid === undefined
      ) {
        return route.fulfill({ status: 400, json: { error: 'missing param: sid' } });
      }
      if (
        (body.kind === 'subscribe' || body.kind === 'set_allocation') &&
        body.params?.allocation === undefined
      ) {
        return route.fulfill({ status: 400, json: { error: 'missing param: allocation' } });
      }
      if (
        (body.kind === 'deposit_init' ||
          body.kind === 'withdraw' ||
          body.kind === 'withdraw_rex') &&
        body.params?.lamports === undefined
      ) {
        return route.fulfill({ status: 400, json: { error: 'missing param: lamports' } });
      }
      // UI specs never land transactions; return an error so flows surface it.
      return route.fulfill({ status: 400, json: { error: 'mocked' } });
    }
    return route.fulfill({ status: 404, json: { error: 'unmocked path ' + p } });
  });
}

/** Connect the devnet UnsafeBurner wallet. There is no standalone connect
 *  CTA (user directive 2026-08-03) — for guests the Fund CTA routes to the
 *  wallet modal. If the adapter autoConnected first, Fund opens the deposit
 *  sheet instead: close it and the session is already connected. */
export async function connectBurner(page: Page) {
  await page.getByTestId('fund').click();
  const burner = page.getByRole('button', { name: /Burner Wallet/i });
  const chip = page.getByTestId('deposit-chip-1');
  await expect(burner.or(chip).first()).toBeVisible({ timeout: 8_000 });
  if ((await burner.count()) > 0) {
    await burner.click();
  } else {
    await page.getByTestId('sheet-close').click();
  }
}

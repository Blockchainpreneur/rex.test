// M6.8 (API side) — custodial fund routes: dual balances (§6.1), deposit
// address allocation, withdraw queueing. Fastify injected, deps mocked.

import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { FundLedger, REX_BASE, DepositTracker } from '../src/fund/index.js';
import { FundStore } from '../src/fund/store.js';
import { registerFundRoutes, type FundRouteDeps } from '../src/fund/routes.js';
import { installJsonBodyParser } from '../src/jsonBodyParser.js';

const WALLET = 'Ewo6ZHf6WalletWalletWalletWalletWalletW2GME1';

function mkApp(over: Partial<FundRouteDeps> = {}) {
  const store = new FundStore(':memory:');
  const ledger = new FundLedger();
  const deps: FundRouteDeps = {
    store,
    ledger,
    nowMs: () => 1000,
    depositAddressFor: (i) => `HDADDR_${i}`,
    fundEquityUsd: () => 0,
    rexPriceUsd: () => 0.0002,
    poolReserveUsd: () => 16_000,
    requestWithdraw: (u) => `wd_${u.slice(0, 4)}`,
    ...over,
  };
  const app = Fastify();
  installJsonBodyParser(app); // same tolerant parser server.ts installs
  registerFundRoutes(app, deps);
  return { app, store, ledger, deps };
}

describe('/fund/address', () => {
  it('allocates + persists the HD address once, returns the §5 dynamic cap', async () => {
    const { app, store } = mkApp();
    const r1 = await app.inject({ method: 'GET', url: `/fund/address/${WALLET}` });
    expect(r1.statusCode).toBe(200);
    const b1 = r1.json();
    expect(b1.depositAddress).toBe('HDADDR_0');
    expect(b1.depositCapUsd).toBe(320); // 2% × $16k
    expect(b1.accepts).toEqual(['SOL']); // USDC not advertised until the sweep leg is wired (S5)
    expect(b1.minDepositSol).toBe(0.008); // same gate onDeposit enforces — UI blocks below it
    // second call: same address, no re-derivation drift
    const r2 = await app.inject({ method: 'GET', url: `/fund/address/${WALLET}` });
    expect(r2.json().depositAddress).toBe('HDADDR_0');
    expect(store.getUser(WALLET)!.deposit_address).toBe('HDADDR_0');
  });

  it('rejects malformed wallets', async () => {
    const { app } = mkApp();
    const r = await app.inject({ method: 'GET', url: '/fund/address/short' });
    expect(r.statusCode).toBe(400);
  });

  it('refreshes the reserve before the cap so it is never a cold-start 0', async () => {
    let reserve = 0; // cold start → reserve-based cap would be 0 (funding blocked)
    let refreshed = 0;
    const { app } = mkApp({
      poolReserveUsd: () => reserve,
      ensureFreshMarket: async () => {
        refreshed += 1;
        reserve = 16_000; // a fresh read populates the reserve
      },
    });
    const r = await app.inject({ method: 'GET', url: `/fund/address/${WALLET}` });
    expect(refreshed).toBe(1);
    expect(r.json().depositCapUsd).toBe(320); // 2% × $16k, not 0
  });

  it('the effective cap is never 0 so a failed pool read never blocks funding', async () => {
    const { app } = mkApp({
      poolReserveUsd: () => 0, // pool read failed → reserve-based cap = 0
      effectiveDepositCapUsd: () => 500, // operator floors to a non-zero default
    });
    const r = await app.inject({ method: 'GET', url: `/fund/address/${WALLET}` });
    expect(r.json().depositCapUsd).toBe(500); // never 0 → user can fund
  });
});

describe('/fund/balances — §6.1 dual, never combined', () => {
  it('returns zeroes for unknown users and separated balances for holders', async () => {
    const { app, store, ledger } = mkApp({ fundEquityUsd: () => 150 });
    const r0 = await app.inject({ method: 'GET', url: `/fund/balances/${WALLET}` });
    expect(r0.json()).toEqual({ tradingUsd: 0, rexUnits: '0', rexAmount: 0, rexUsd: 0, bufferedUsd: 0, pendingDeposits: 0 });

    store.ensureUser(WALLET, 1);
    ledger.creditDeposit(WALLET, 100, 0, 1); // 100 shares @ nav 1
    ledger.creditRexUnits(WALLET, 1_000_000n * REX_BASE, 0.0001236);
    // A sub-$5 trade half sits in the deposit buffer awaiting the HL minimum —
    // it is the USER'S money and must be visible (live 2026-08-12: an invisible
    // 4.35 read as "half my deposit is missing").
    store.saveBuffer(WALLET, 4.35);
    const r1 = await app.inject({ method: 'GET', url: `/fund/balances/${WALLET}` });
    const b = r1.json();
    expect(b.tradingUsd).toBeCloseTo(150, 9); // 100 shares × nav 1.5
    expect(b.rexUnits).toBe((1_000_000n * REX_BASE).toString());
    expect(b.rexAmount).toBeCloseTo(1_000_000, 6); // real token quantity (6-dec)
    expect(b.rexUsd).toBeCloseTo(200, 6); // 1M tokens × $0.0002
    expect(b.bufferedUsd).toBeCloseTo(4.35, 9); // buffered trade half — never invisible
    // no combined field server-side — the UI computes Total = trading+buffered+rex
    expect(Object.keys(b).sort()).toEqual(['bufferedUsd', 'pendingDeposits', 'rexAmount', 'rexUnits', 'rexUsd', 'tradingUsd']);
  });

  it('pendingDeposits drops to 0 once the REX leg settles (REX-only trade leg stays PENDING) [H1]', async () => {
    const { app, store } = mkApp();
    store.ensureUser(WALLET, 1);
    const tracker = new DepositTracker();
    const row = tracker.register({
      userId: WALLET,
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 11_000_000n,
      txSignature: 'DEPSIG_H1',
      slot: 1,
      blockTimeMs: 1,
    })!;
    store.insertDeposit(row, 'SRC');
    // Before settlement: the deposit is in flight → counted.
    const before = (await app.inject({ method: 'GET', url: `/fund/balances/${WALLET}` })).json();
    expect(before.pendingDeposits).toBe(1);
    // REX leg settles; trade leg stays PENDING_SOL_CONFIRM forever (REX-only).
    tracker.advanceRex(row.txSignature, 'SWAPPING_REX', 2, null);
    tracker.advanceRex(row.txSignature, 'REX_SETTLED', 3, 'BUYSIG');
    store.updateDeposit(row, row.history.at(-1));
    const after = (await app.inject({ method: 'GET', url: `/fund/balances/${WALLET}` })).json();
    expect(after.pendingDeposits).toBe(0); // NOT stuck at 1 forever
  });

  it('refreshes the market cache before reading so the price is never stale', async () => {
    let price = 0; // cold-start zero
    let refreshed = 0;
    const { app, store, ledger } = mkApp({
      rexPriceUsd: () => price,
      ensureFreshMarket: async () => {
        refreshed += 1;
        price = 0.0002; // a fresh fetch populates the price
      },
    });
    store.ensureUser(WALLET, 1);
    ledger.creditRexUnits(WALLET, 1_000_000n * REX_BASE, 0.0002);
    const r = await app.inject({ method: 'GET', url: `/fund/balances/${WALLET}` });
    const b = r.json();
    expect(refreshed).toBe(1); // the route awaited the refresh
    expect(b.rexAmount).toBeCloseTo(1_000_000, 6); // real quantity, price-independent
    expect(b.rexUsd).toBeCloseTo(200, 6); // valued with the FRESH price, not the 0
  });
});

describe('/fund/withdraw', () => {
  it('404s unknown, 400s empty accounts, queues holders', async () => {
    const { app, store, ledger } = mkApp();
    const r404 = await app.inject({ method: 'POST', url: `/fund/withdraw/${WALLET}` });
    expect(r404.statusCode).toBe(404);

    store.ensureUser(WALLET, 1);
    const r400 = await app.inject({ method: 'POST', url: `/fund/withdraw/${WALLET}` });
    expect(r400.statusCode).toBe(400);

    ledger.creditDeposit(WALLET, 10, 0, 1);
    const rOk = await app.inject({ method: 'POST', url: `/fund/withdraw/${WALLET}` });
    expect(rOk.json().withdrawalId).toBe(`wd_${WALLET.slice(0, 4)}`);
  });

  // Regression: the web proxy stamps `content-type: application/json` on the
  // bodyless withdraw POST. Fastify's default parser 400s an EMPTY json body
  // (FST_ERR_CTP_EMPTY_JSON_BODY) so the withdraw silently never enqueued —
  // this is exactly the "no me deja hacer el withdraw" the user reported.
  it('enqueues a bodyless application/json POST (proxy default content-type) [M6.24]', async () => {
    const { app, store, ledger } = mkApp();
    store.ensureUser(WALLET, 1);
    ledger.creditDeposit(WALLET, 10, 0, 1);
    const r = await app.inject({
      method: 'POST',
      url: `/fund/withdraw/${WALLET}`,
      headers: { 'content-type': 'application/json' }, // no payload → empty body
    });
    expect(r.statusCode).toBe(200); // NOT 400 FST_ERR_CTP_EMPTY_JSON_BODY
    expect(r.json().withdrawalId).toBe(`wd_${WALLET.slice(0, 4)}`);
  });

  // A malformed body must still be rejected — the tolerance is for EMPTY only.
  it('still 400s a malformed application/json body', async () => {
    const { app, store, ledger } = mkApp();
    store.ensureUser(WALLET, 1);
    ledger.creditDeposit(WALLET, 10, 0, 1);
    const r = await app.inject({
      method: 'POST',
      url: `/fund/withdraw/${WALLET}`,
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(r.statusCode).toBe(400);
  });
});

// §6.1 v2 (user directive 2026-08-12) — the Strategy screen shows the ONE live
// copy strategy: the fund's own aggregate positions + recent fills, real-time.
// Copy is ALWAYS ON (server-side mirror pass) — no user activation exists.
describe('/fund/strategy — single live copy strategy', () => {
  const live = {
    equityUsd: 122.08,
    positions: [
      { coin: 'HYPE', side: 'short' as const, size: 7.52, entryPx: 54.57, markPx: 54.4, unrealizedUsd: 1.28 },
      { coin: 'ZEC', side: 'short' as const, size: 0.07, entryPx: 483.61, markPx: 480.2, unrealizedUsd: 0.24 },
    ],
    fills: [{ coin: 'HYPE', side: 'sell' as const, size: 7.17, px: 54.724, timeMs: 1786515073145 }],
  };

  it('returns the live positions + fills with autopilot always on', async () => {
    const { app } = mkApp({ strategyLive: async () => live });
    const r = await app.inject({ method: 'GET', url: '/fund/strategy' });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.live).toBe(true);
    expect(b.autopilot).toBe(true); // copy runs by itself — no activation step
    expect(b.equityUsd).toBeCloseTo(122.08, 9);
    expect(b.positions).toHaveLength(2);
    expect(b.positions[0]).toMatchObject({ coin: 'HYPE', side: 'short', size: 7.52 });
    expect(b.fills[0]).toMatchObject({ coin: 'HYPE', side: 'sell', px: 54.724 });
  });

  it('degrades honestly when the HL feed is unavailable (no fake zeros)', async () => {
    const { app } = mkApp(); // no strategyLive seam wired
    const r = await app.inject({ method: 'GET', url: '/fund/strategy' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ live: false, autopilot: true, positions: [], fills: [] });
  });

  it('hard-fails if ANY address would leak into the payload (leader rule)', async () => {
    const poisoned = { ...live, fills: [{ ...live.fills[0]!, coin: '0x9d6ca7aad4c3cbb1cc18b5e7b8e59496a03bb22f' }] };
    const { app } = mkApp({ strategyLive: async () => poisoned });
    const r = await app.inject({ method: 'GET', url: '/fund/strategy' });
    expect(r.statusCode).toBe(500);
    expect(JSON.stringify(r.json())).not.toContain('0x9d6ca7');
  });
});

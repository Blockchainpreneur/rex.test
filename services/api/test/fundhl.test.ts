// M6.5 — mirror planning + live-pass discipline (mocked ports).

import { describe, expect, it } from 'vitest';
import {
  planMirrorOrders,
  restingLimitPx,
  mirrorPass,
  szToWire,
  pxToWire,
  type FundSnapshot,
  type HlPorts,
  type LeaderSnapshot,
} from '../src/fund/hlLive.js';
import { HL_DEXES } from '../src/fund/index.js';
import type { MirrorOrder } from '../src/fund/mirror.js';
import { effectiveSplitFrac } from '../src/fund/operator.js';

// §1.1 strand-safety invariant — 50/50 is the DEFAULT, but the trade half is
// only ever swept once the CCTP→HL rail is proven live. Before that, or under
// the FUND_REX_ONLY override, every deposit is 100% withdrawable REX.
describe('effectiveSplitFrac — strand-safe 50/50', () => {
  it('routes 100% → REX while the trade rail is NOT live (no strand)', () => {
    expect(effectiveSplitFrac({ rexOnly: false, tradeRailLive: false, split: 0.5 })).toBe(1);
  });
  it('splits 50/50 the moment the trade rail IS live', () => {
    expect(effectiveSplitFrac({ rexOnly: false, tradeRailLive: true, split: 0.5 })).toBe(0.5);
  });
  it('FUND_REX_ONLY hard-forces REX-only even when the rail is live', () => {
    expect(effectiveSplitFrac({ rexOnly: true, tradeRailLive: true, split: 0.5 })).toBe(1);
  });
});

const allDex = (main: number): Record<string, number> =>
  Object.fromEntries(HL_DEXES.map((d) => [d, d === '' ? main : 0]));

const fund = (equity: number, positions: FundSnapshot['positions'] = []): FundSnapshot => ({
  accountValueByDex: allDex(equity),
  spotFreeUsdc: 0,
  positions,
});

const leader = (
  equity: number,
  positions: LeaderSnapshot['positions'],
  exposureFactor = 1,
): LeaderSnapshot => ({ accountValueByDex: allDex(equity), positions, exposureFactor });

describe('planMirrorOrders', () => {
  it('scales leader positions by equity ratio and sums across leaders', () => {
    // fund $1000; leader A $10k with 1 ETH long; leader B $20k with 1 ETH long
    const orders = planMirrorOrders(
      fund(1000),
      [leader(10_000, [{ coin: 'ETH', szi: 1 }]), leader(20_000, [{ coin: 'ETH', szi: 1 }])],
      { ETH: 3000 },
    );
    // targets: 0.1 + 0.05 = 0.15 ETH → $450 ≥ $10 floor
    expect(orders).toEqual([{ coin: 'ETH', deltaSize: expect.closeTo(0.15, 9) }]);
  });

  it('emits nothing under the $10 HL floor (tiny fund ⇒ zero orders)', () => {
    // $5.50 equity — the $11-test caveat made executable: no order can clear $10
    const orders = planMirrorOrders(
      fund(5.5),
      [leader(10_000, [{ coin: 'ETH', szi: 1 }, { coin: 'BTC', szi: 0.2 }])],
      { ETH: 3000, BTC: 60_000 },
    );
    expect(orders).toEqual([]);
  });

  it('closes coins no leader targets any more', () => {
    const orders = planMirrorOrders(
      fund(1000, [{ coin: 'SOL', szi: 5 }]),
      [leader(10_000, [{ coin: 'ETH', szi: 1 }])],
      { ETH: 3000, SOL: 74 },
    );
    const sol = orders.find((o) => o.coin === 'SOL');
    expect(sol!.deltaSize).toBeCloseTo(-5, 9);
  });

  it('throws when a builder dex is missing from a snapshot (hidden positions)', () => {
    const bad = { ...leader(10_000, [{ coin: 'ETH', szi: 1 }]) };
    bad.accountValueByDex = { '': 10_000 }; // 9 builder dexes missing
    expect(() => planMirrorOrders(fund(1000), [bad], { ETH: 3000 })).toThrow(/missing clearinghouse/);
  });

  it('skips coins with no mid this pass instead of ordering blind', () => {
    const orders = planMirrorOrders(fund(1000), [leader(10_000, [{ coin: 'NEW', szi: 3 }])], {});
    expect(orders).toEqual([]);
  });
});

describe('restingLimitPx', () => {
  it('buys rest below mid, sells above, 5 significant figures', () => {
    expect(restingLimitPx(3000, true)).toBeLessThan(3000);
    expect(restingLimitPx(3000, false)).toBeGreaterThan(3000);
    expect(String(restingLimitPx(3456.789, true)).replace(/[.0]/g, '').length).toBeLessThanOrEqual(5);
  });
});

describe('mirrorPass', () => {
  function ports(
    fundSnap: FundSnapshot,
    leaderSnap: LeaderSnapshot,
    mids: Record<string, number>,
    resting: Array<{ coin: string; oid: number }> = [],
  ) {
    const placed: Array<{ o: MirrorOrder; px: number; reduceOnly: boolean }> = [];
    const cancelled: Array<{ coin: string; oid: number }> = [];
    let open = [...resting];
    const p: HlPorts = {
      fundSnapshot: async () => fundSnap,
      leaderSnapshot: async () => leaderSnap,
      mids: async () => mids,
      placeOrder: async (o, px, reduceOnly) => void placed.push({ o, px, reduceOnly }),
      withdrawUsdc: async () => undefined,
      openOrders: async () => open,
      cancelOrders: async (cs) => {
        cancelled.push(...cs);
        open = open.filter((r) => !cs.some((c) => c.oid === r.oid));
      },
    };
    return { p, placed, cancelled };
  }

  it('places passive limits; plain increase is NOT reduceOnly', async () => {
    const { p, placed } = ports(fund(1000), leader(10_000, [{ coin: 'ETH', szi: 1 }]), { ETH: 3000 });
    await mirrorPass(p, '0xfund', [{ address: '0xleader', exposureFactor: 1 }]);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.reduceOnly).toBe(false);
    expect(placed[0]!.px).toBeLessThan(3000); // buy rests below mid
  });

  it('a zero-crossing delta is capped at the close and sent reduceOnly', async () => {
    // fund long 2 SOL; leaders now want net short 3 SOL → delta −5 crosses zero
    const { p, placed } = ports(
      fund(1000, [{ coin: 'SOL', szi: 2 }]),
      leader(10_000, [{ coin: 'SOL', szi: -30 }]),
      { SOL: 74 },
    );
    await mirrorPass(p, '0xfund', [{ address: '0xleader', exposureFactor: 1 }]);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.o.deltaSize).toBeCloseTo(-2, 9); // close only, no flip in one order
    expect(placed[0]!.reduceOnly).toBe(true);
    expect(placed[0]!.px).toBeGreaterThan(74); // sell rests above mid
  });

  // Live 2026-08-11: three identical 0.34 HYPE asks stacked on mainnet — each
  // pass re-planned the same delta (position unchanged while the order RESTS)
  // and placed again. Cancel-and-replace: every pass starts by cancelling the
  // fund's resting orders, so the book never holds more than one pass's plan.
  it('cancels resting orders before placing (no stacking across passes)', async () => {
    const { p, placed, cancelled } = ports(
      fund(20), // small fund mirroring a short — same shape as the live incident
      leader(200, [{ coin: 'HYPE', szi: -10 }]),
      { HYPE: 54.5 },
      [
        { coin: 'HYPE', oid: 111 },
        { coin: 'HYPE', oid: 222 },
        { coin: 'HYPE', oid: 333 },
      ],
    );
    await mirrorPass(p, '0xfund', [{ address: '0xleader', exposureFactor: 1 }]);
    expect(cancelled.map((c) => c.oid)).toEqual([111, 222, 333]);
    expect(placed).toHaveLength(1); // exactly one fresh order, never a 4th stack
    expect(placed[0]!.o.deltaSize).toBeLessThan(0);
  });

  it('skips the cancel call entirely when nothing is resting', async () => {
    const { p, placed, cancelled } = ports(fund(1000), leader(10_000, [{ coin: 'ETH', szi: 1 }]), { ETH: 3000 });
    await mirrorPass(p, '0xfund', [{ address: '0xleader', exposureFactor: 1 }]);
    expect(cancelled).toEqual([]);
    expect(placed).toHaveLength(1);
  });

  it('a cancel race (order filled mid-cancel) does not abort the pass', async () => {
    const { p, placed } = ports(
      fund(1000),
      leader(10_000, [{ coin: 'ETH', szi: 1 }]),
      { ETH: 3000 },
      [{ coin: 'ETH', oid: 999 }],
    );
    p.cancelOrders = async () => {
      throw new Error('Order was never placed, already canceled, or filled');
    };
    await mirrorPass(p, '0xfund', [{ address: '0xleader', exposureFactor: 1 }]);
    expect(placed).toHaveLength(1); // pass survives; snapshot after the race governs
  });
});

describe('HL wire rounding — a raw float 422s the whole order (live 2026-08-11)', () => {
  it('szToWire FLOORS to szDecimals (a mirror must never over-size)', () => {
    expect(szToWire(0.3459564408562087, 2)).toBe('0.34'); // the real rejected size
    expect(szToWire(-0.349, 2)).toBe('0.34'); // abs + floor
    expect(szToWire(0.009, 2)).toBe('0.00'); // floors to zero → caller skips
    expect(szToWire(123.456789, 0)).toBe('123');
  });

  it('pxToWire keeps ≤5 significant figures and ≤(6−szDecimals) decimals', () => {
    expect(pxToWire(54.526, 2)).toBe('54.526'); // already legal
    expect(pxToWire(54.526789, 2)).toBe('54.527'); // 5 sig figs
    expect(pxToWire(0.00123456, 0)).toBe('0.001235'); // 6 decimals cap (szDec 0)
    expect(pxToWire(123456, 2)).toBe('123460'); // big px → sig-fig rounding only
  });
});

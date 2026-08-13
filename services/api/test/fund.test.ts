// PRD-MAINNET fund core — exhaustive vectors including the §7.4 numeric
// verification table (exact, integer-domain) and every "corrección
// obligatoria" the spec marks as product-destroying if wrong.

import { describe, expect, it } from 'vitest';
import {
  DepositTracker, FundLedger, WithdrawQueue,
  backoffMs, canTransition, checkBind, crystallizeEpoch, crystallizeLotsA,
  crystallizeLotsB, crystallizeStreamA, crystallizeStreamB, depositCapUsd,
  equityTotal, firstPayoutEligible, leaderEquity, mirrorDelta, navPerShare,
  nextTrancheUsd, planTwap, planWithdraw, randomizeTranche,
  referralCodeFromBytes, sharesOf, targetPositionSize, unitsOf,
  usdToRexUnits, withdrawFeeUsd, withdrawRexSources,
  HL_DEXES, MAX_RETRIES, REX_BASE,
} from '../src/fund/index.js';

const TOKENS = (n: number) => BigInt(n) * REX_BASE; // whole REX → base units
const P0 = 0.0001236; // §0 launch price

// ---------------------------------------------------------------- §7.4 table
describe('stream B — §7.4 verification table (HWM by PRICE, never value)', () => {
  it('cycle 1: 1,000,000 tokens, $0.0001236 → $0.0002 charges exactly 114,600 tokens', () => {
    const r = crystallizeStreamB(TOKENS(1_000_000), 0.0002, P0, false);
    expect(r.profitUsd).toBeCloseTo(76.4, 6);
    expect(r.feeUsd).toBeCloseTo(22.92, 6);
    expect(r.unitsFee).toBe(TOKENS(114_600)); // integer-exact
    expect(r.newHwmPrice).toBe(0.0002);
  });

  it('cycle 2: price back at $0.0001236 → NO fee, HWM stays $0.0002', () => {
    const r = crystallizeStreamB(TOKENS(885_400), P0, 0.0002, false);
    expect(r.feeUsd).toBe(0);
    expect(r.unitsFee).toBe(0n);
    expect(r.newHwmPrice).toBe(0.0002); // never lowered
  });

  it('cycle 3: $0.0003 charges on the NEW ground only; user keeps ~79.7% of appreciation', () => {
    const r = crystallizeStreamB(TOKENS(885_400), 0.0003, 0.0002, false);
    expect(r.profitUsd).toBeCloseTo(88.54, 6);
    // exact integer math: floor(885,400 × 0.0001 × 0.3 / 0.0003) = 88,540
    // tokens (the spec table shows 88,533 from a pre-rounded $26.56 fee).
    expect(r.unitsFee).toBe(TOKENS(88_540));
    const unitsAfter = TOKENS(885_400) - r.unitsFee; // 796,860 tokens
    const valueUsd = (Number(unitsAfter) / Number(REX_BASE)) * 0.0003;
    expect(valueUsd / 300).toBeCloseTo(0.7969, 3); // vs $300 fee-free
  });

  it('oscillating token: 12 round trips charge exactly ONCE (the anti-destruction property)', () => {
    let units = TOKENS(1_000_000);
    let hwm = 0.0001;
    let charges = 0;
    for (let i = 0; i < 12; i++) {
      const up = crystallizeStreamB(units, 0.0002, hwm, false);
      units -= up.unitsFee;
      hwm = up.newHwmPrice;
      if (up.unitsFee > 0n) charges++;
      const down = crystallizeStreamB(units, 0.0001, hwm, false);
      units -= down.unitsFee;
      hwm = down.newHwmPrice;
      if (down.unitsFee > 0n) charges++;
    }
    expect(charges).toBe(1); // only the first ascent is new ground
    expect(units).toBe(TOKENS(1_000_000) - TOKENS(150_000)); // 30% of the single $100→$200 gain
    expect(hwm).toBe(0.0002);
  });

  it('referral split is 5/30 exact with remainder to platform (no dust lost)', () => {
    const r = crystallizeStreamB(TOKENS(1_000_000), 0.0002, P0, true);
    expect(r.unitsReferrer).toBe(TOKENS(19_100)); // 114,600 × 5/30
    expect(r.unitsPlatform + r.unitsReferrer).toBe(r.unitsFee);
    const dusty = crystallizeStreamB(7n * 30n, 0.0002, 0.0001, true); // tiny holding
    expect(dusty.unitsPlatform + dusty.unitsReferrer).toBe(dusty.unitsFee);
  });

  it('fee never exceeds the holding and never charges at flat price', () => {
    const flat = crystallizeStreamB(TOKENS(10), 0.0002, 0.0002, false);
    expect(flat.unitsFee).toBe(0n);
    const r = crystallizeStreamB(1n, 100, 0.0001, false); // absurd apreciation, 1 base unit
    expect(r.unitsFee <= 1n).toBe(true);
  });
});

// ------------------------------------------------------------------ stream A
describe('stream A — NAV HWM (§3.5)', () => {
  it('charges 30% only above HWM and ratchets it', () => {
    const r = crystallizeStreamA(1000, 1.2, 1.0);
    expect(r.profitUsd).toBeCloseTo(200);
    expect(r.feeUsd).toBeCloseTo(60);
    expect(r.newHwmNav).toBe(1.2);
  });
  it('loss: zero fee, HWM untouched', () => {
    const r = crystallizeStreamA(1000, 0.8, 1.0);
    expect(r.feeUsd).toBe(0);
    expect(r.newHwmNav).toBe(1.0);
  });
  it('withdrawFeeUsd settles per lot on the current nav', () => {
    expect(withdrawFeeUsd([{ shares: 500, hwmNav: 1.0 }], 1.1)).toBeCloseTo(15);
    expect(withdrawFeeUsd([{ shares: 500, hwmNav: 1.0 }], 0.9)).toBe(0);
    // mixed book: only the lot below the mark pays
    expect(withdrawFeeUsd([
      { shares: 500, hwmNav: 1.0 },
      { shares: 100, hwmNav: 2.0 },
    ], 1.1)).toBeCloseTo(15);
  });
});

// ------------------------------------------------------- shares / NAV / §3.3
describe('shares & NAV (§3.2–§3.3)', () => {
  it('equityTotal REQUIRES every clearinghouse incl. builder DEXes', () => {
    const full: Record<string, number> = {};
    for (const d of HL_DEXES) full[d] = 100;
    expect(equityTotal(full, 50)).toBe(100 * HL_DEXES.length + 50);
    const missing = { ...full };
    delete missing['vntl'];
    expect(() => equityTotal(missing, 50)).toThrow(/vntl/);
  });

  it('bootstrap nav=1.0; later deposits buy at the running NAV', () => {
    const l = new FundLedger();
    expect(navPerShare(0, 0)).toBe(1.0);
    const a = l.creditDeposit('alice', 100, 0, P0); // empty fund → nav 1.0
    expect(a.sharesIssued).toBe(100);
    // fund doubles to $200 equity before bob arrives → nav 2.0
    const b = l.creditDeposit('bob', 100, 200, P0);
    expect(b.navAtCredit).toBe(2.0);
    expect(b.sharesIssued).toBe(50);
    expect(l.totalShares).toBe(150);
    // alice owns 2/3 of a $300 fund
    expect(sharesOf(l.user('alice')) * navPerShare(300, l.totalShares)).toBeCloseTo(200);
  });

  it('hwm_entrada is PER LOT (per-deposit), not global', () => {
    const l = new FundLedger();
    l.creditDeposit('u', 100, 0, P0); // lot 100 @ hwm 1.0
    l.creditDeposit('u', 100, 400, P0); // lot 25 @ hwm 4.0
    expect(l.user('u').lots).toEqual([
      { shares: 100, hwmNav: 1.0 },
      { shares: 25, hwmNav: 4.0 },
    ]);
    // at nav 4.0: the fresh lot owes NOTHING; the old lot pays on ITS gap only
    expect(withdrawFeeUsd([l.user('u').lots[1]!], 4.0)).toBe(0);
    expect(withdrawFeeUsd(l.user('u').lots, 4.0)).toBeCloseTo(100 * 3 * 0.3);
    // equal-mark deposits merge into one lot (no unbounded lot growth)
    l.creditDeposit('u', 125, 500, P0); // nav 4.0 again → merges
    expect(l.user('u').lots.length).toBe(2);
  });

  it('NAV ≤ 0 (wipeout / bad debt) halts issuance instead of minting Infinity', () => {
    const l = new FundLedger();
    l.creditDeposit('u', 100, 0, P0);
    expect(() => l.creditDeposit('v', 100, 0, P0)).toThrow(/wipeout/); // nav 0
    expect(() => l.creditDeposit('v', 100, -50, P0)).toThrow(/wipeout/); // bad debt
    expect(l.totalShares).toBe(100); // ledger untouched
  });

  it('crystallized ground is never re-taxed AND new capital never rides fee-free (per-lot)', () => {
    const l = new FundLedger();
    l.creditDeposit('u', 100, 0, P0); // 100 shares @ nav 1.0
    // crystallize at nav 2.0 → that lot's mark is 2.0 (1.0→2.0 already taxed)
    l.setLots('u', [{ shares: 100, hwmNav: 2.0 }]);
    // nav crashes to 1.0; user deposits more → NEW lot at 1.0, old mark intact
    l.creditDeposit('u', 100, 100, P0); // equity 100 / 100 shares → nav 1.0
    expect(l.user('u').lots).toEqual([
      { shares: 100, hwmNav: 2.0 },
      { shares: 100, hwmNav: 1.0 },
    ]);
    // recovery to 2.0: old lot pays NOTHING (already taxed); the new lot pays
    // on ITS OWN ride 1.0→2.0 — no double charge, no free ride.
    expect(withdrawFeeUsd([l.user('u').lots[0]!], 2.0)).toBe(0);
    expect(withdrawFeeUsd(l.user('u').lots, 2.0)).toBeCloseTo(100 * 1.0 * 0.3);
    // same rule for REX price marks under DCA below the mark
    l.creditRexUnits('u', TOKENS(100), 0.0002);
    l.creditRexUnits('u', TOKENS(100), 0.0001); // buy the dip → own lot
    const r = crystallizeLotsB(l.user('u').unitLots, 0.0002, false);
    // bounce-back to 0.0002: the 0.0002 lot is NOT re-charged; only the dip
    // lot pays on its own 0.0001→0.0002 gain (100 tokens × $0.0001 × 30%)
    expect(r.unitsFee).toBe(TOKENS(15));
    expect(r.newLots.reduce((s, x) => s + x.units, 0n)).toBe(TOKENS(200) - TOKENS(15));
  });

  it('ATTACK: huge deposit below a high crystallized mark cannot evade fees', () => {
    // TS-MED-2 regression: with a single Math.max user HWM, 1 share at hwm
    // 1000 let 1M fresh shares ride nav 10→1000 fee-free. Per-lot marks make
    // the new capital pay on its own entry.
    const l = new FundLedger();
    l.setLots('whale', [{ shares: 1, hwmNav: 1000 }]);
    l.totalShares = 1;
    l.creditDeposit('whale', 10_000_000, 10, P0); // nav 10 → 1M shares @ mark 10
    const fee = withdrawFeeUsd(l.user('whale').lots, 1000);
    expect(fee).toBeCloseTo(1_000_000 * (1000 - 10) * 0.3); // $297M — charged in full
  });

  it('runExclusive serializes async critical sections in order', async () => {
    const l = new FundLedger();
    const order: number[] = [];
    const slow = l.runExclusive(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
    });
    const fast = l.runExclusive(async () => {
      order.push(2);
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual([1, 2]); // fast waited for slow — real mutex
  });

  it('burnShares keeps Σ user.shares === totalShares under drift', () => {
    const l = new FundLedger();
    l.creditDeposit('a', 100, 0, P0);
    l.creditDeposit('b', 33.33, 133.33, P0); // irrational share count
    const bShares = sharesOf(l.user('b'));
    l.burnShares('b', bShares); // full exit
    expect(sharesOf(l.user('b'))).toBe(0);
    expect(l.totalShares).toBeCloseTo(sharesOf(l.user('a')), 9); // exact conservation
  });

  it('burn beyond holding throws; unit transfers conserve total', () => {
    const l = new FundLedger();
    l.creditDeposit('u', 100, 0, P0);
    expect(() => l.burnShares('u', 101)).toThrow();
    l.creditRexUnits('u', TOKENS(10), P0);
    l.transferUnits('u', TOKENS(4), 'toTreasury');
    expect(unitsOf(l.user('u'))).toBe(TOKENS(6));
    expect(l.treasuryUnits).toBe(TOKENS(4));
    expect(() => l.transferUnits('u', TOKENS(7), 'toTreasury')).toThrow();
    // multi-lot pro-rata drain conserves the total exactly (flooring residue)
    l.creditRexUnits('u', TOKENS(7), 0.0009);
    const before = unitsOf(l.user('u'));
    l.transferUnits('u', TOKENS(5) + 1n, 'toTreasury');
    expect(unitsOf(l.user('u'))).toBe(before - TOKENS(5) - 1n);
  });

  it('toUser into a drained account demands a mark — never a 0-price lot', () => {
    const l = new FundLedger();
    l.creditRexUnits('u', TOKENS(10), 0.0002);
    l.transferUnits('u', TOKENS(10), 'toTreasury'); // full drain
    // without a price the transfer must refuse (a 0 mark = 30% of everything)
    expect(() => l.transferUnits('u', TOKENS(10), 'toUser')).toThrow(/priceUsdPerRex/);
    l.transferUnits('u', TOKENS(10), 'toUser', 0.0003);
    expect(l.user('u').unitLots).toEqual([{ units: TOKENS(10), hwmPrice: 0.0003 }]);
    // next crystallization at that same price charges nothing
    expect(crystallizeLotsB(l.user('u').unitLots, 0.0003, false).unitsFee).toBe(0n);
  });
});

// -------------------------------------------------------------- withdraw §4.1
describe('withdraw plan — NEVER closes the whole book (§4.1)', () => {
  const book = [
    { coin: 'BTC', size: 2, price: 60_000 },
    { coin: 'ETH', size: -30, price: 3_000 },
  ];
  it('free margin covers → positions untouched', () => {
    const p = planWithdraw(500, 800, 10_000, book);
    expect(p.reductions).toEqual([]);
    expect(p.fromFreeMargin).toBe(500);
  });
  it('shortfall reduces pro-rata, preserving direction, far below full size', () => {
    const p = planWithdraw(1_500, 500, 10_000, book); // fraction = 1000/10000 = 0.1
    expect(p.fromFreeMargin).toBe(500);
    expect(p.reductions).toEqual([
      { coin: 'BTC', reduceSize: 0.2 },
      { coin: 'ETH', reduceSize: -3 },
    ]);
    for (const [i, r] of p.reductions.entries()) {
      expect(Math.abs(r.reduceSize)).toBeLessThan(Math.abs(book[i]!.size)); // never a close-all
    }
  });
  it('withdraw queue is strictly sequential under a global lock', () => {
    const q = new WithdrawQueue();
    q.enqueue('w1');
    q.enqueue('w2');
    expect(q.begin()).toBe('w1');
    expect(() => q.begin()).toThrow(/lock/);
    q.finish('w1');
    expect(q.begin()).toBe('w2');
  });
});

// ---------------------------------------------------------- epoch job (§7.6)
describe('weekly crystallization (§7.6)', () => {
  function setup() {
    const l = new FundLedger();
    l.creditDeposit('inv', 1000, 0, 0.0001); // referred user
    l.creditRexUnits('inv', TOKENS(1_000_000), 0.0001);
    l.creditDeposit('solo', 1000, 1000, 0.0001); // nav 1.0 still
    const charged = new Set<string>();
    const already = (u: string, e: string, s: string) => charged.has(`${u}|${e}|${s}`);
    const mark = (es: { userId: string; epochId: string; stream: string }[]) =>
      es.forEach((e) => charged.add(`${e.userId}|${e.epochId}|${e.stream}`));
    return { l, already, mark };
  }

  it('charges both streams, routes 5/30 of referred stream-A fees to ONE aggregate', () => {
    const { l, already, mark } = setup();
    const res = crystallizeEpoch(l, '2026-W32', 1.5, 0.0002, (u) => (u === 'inv' ? 'ref' : null), already);
    mark(res.entries);
    const aInv = res.entries.find((e) => e.userId === 'inv' && e.stream === 'A')!;
    expect(aInv.feeUsd).toBeCloseTo(1000 * 0.5 * 0.3); // 150
    const aSolo = res.entries.find((e) => e.userId === 'solo' && e.stream === 'A')!;
    expect(aSolo.referrerUserId).toBeNull();
    expect(res.referrerUsdAggregate).toBeCloseTo(150 * (5 / 30)); // 25 — single batched TWAP
    const bInv = res.entries.find((e) => e.userId === 'inv' && e.stream === 'B')!;
    expect(bInv.unitsFee).toBe(TOKENS(150_000)); // 1M tokens, 0.0001→0.0002, 30%
    expect(l.treasuryUnits).toBe(bInv.unitsFee);
    // The ratchet is a CHARGE: the mark rises and the 30% is collected as
    // platform shares (inv: fee $150 @ nav 1.5 = 100 shares; solo likewise).
    expect(l.user('inv').lots).toEqual([{ shares: 900, hwmNav: 1.5 }]);
    expect(l.user('__platform__').lots).toEqual([{ shares: 200, hwmNav: 1.5 }]);
    expect(l.totalShares).toBeCloseTo(2000); // burn == mint, NAV untouched
    expect(l.user('inv').unitLots).toEqual([{ units: TOKENS(850_000), hwmPrice: 0.0002 }]);
  });

  it('rolls back EVERYTHING if apply throws mid-epoch (no half-updated HWMs)', () => {
    const { l, already } = setup();
    const invUnitsBefore = unitsOf(l.user('inv'));
    const lotsBefore = l.user('inv').lots.map((x) => ({ ...x }));
    const treasuryBefore = l.treasuryUnits;
    // Force a mid-apply failure on the stream-B charge commit
    const original = l.applyUnitCharge.bind(l);
    let calls = 0;
    l.applyUnitCharge = (..._args: Parameters<typeof original>) => {
      calls += 1;
      throw new Error('simulated persistence failure');
    };
    expect(() => crystallizeEpoch(l, 'W9', 1.5, 0.0002, () => null, already)).toThrow(/simulated/);
    l.applyUnitCharge = original;
    expect(calls).toBeGreaterThan(0);
    expect(unitsOf(l.user('inv'))).toBe(invUnitsBefore);
    expect(l.user('inv').lots).toEqual(lotsBefore); // A-stream marks also reverted
    expect(l.treasuryUnits).toBe(treasuryBefore);
    // retry after the failure charges exactly once
    const retry = crystallizeEpoch(l, 'W9', 1.5, 0.0002, () => null, already);
    expect(retry.entries.length).toBeGreaterThan(0);
  });

  it('re-running the same epoch is a no-op (idempotent per user/epoch/stream)', () => {
    const { l, already, mark } = setup();
    const r1 = crystallizeEpoch(l, 'W1', 1.5, 0.0002, () => null, already);
    mark(r1.entries);
    const unitsAfter = unitsOf(l.user('inv'));
    const r2 = crystallizeEpoch(l, 'W1', 1.5, 0.0002, () => null, already);
    expect(r2.entries).toEqual([]);
    expect(unitsOf(l.user('inv'))).toBe(unitsAfter);
  });

  it('multi-lot epoch: dip lot pays, high lot untouched, lots merge at the new mark', () => {
    const l = new FundLedger();
    l.creditDeposit('u', 100, 0, 0.0001);
    l.creditRexUnits('u', TOKENS(1000), 0.0002); // bought high
    l.creditRexUnits('u', TOKENS(1000), 0.0001); // bought the dip
    const res = crystallizeEpoch(l, 'W1', 1.0, 0.0002, () => null, () => false);
    const b = res.entries.find((e) => e.stream === 'B')!;
    expect(b.unitsFee).toBe(TOKENS(150)); // only the dip lot: 1000 × 0.0001 × 30% / 0.0002
    expect(l.user('u').unitLots).toEqual([{ units: TOKENS(1850), hwmPrice: 0.0002 }]);
  });
});

// ------------------------------------------------------------- referrals §7
describe('referrals (§7.1–§7.2, §7.7)', () => {
  it('code: 6 bytes → base58, deterministic', () => {
    const c = referralCodeFromBytes(new Uint8Array([1, 2, 3, 4, 5, 6]));
    expect(c).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
    expect(referralCodeFromBytes(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBe(c);
    expect(() => referralCodeFromBytes(new Uint8Array([1]))).toThrow();
  });

  const base = {
    inviteeUserId: 'b', referrerUserId: 'a', inviteeDepositState: 'ACTIVE',
    inviteeFundingSources: ['srcB'], referrerFundingSources: ['srcA'],
    walletsInteractedOnchain: false, referrerAncestry: [], existingReferrer: null,
  };
  it('binds only on ACTIVE first funding, immutable, no self/circular/shared-source', () => {
    expect(checkBind(base)).toEqual({ ok: true });
    expect(checkBind({ ...base, inviteeDepositState: 'HL_CREDITED' })).toMatchObject({ reason: 'not_active' });
    expect(checkBind({ ...base, existingReferrer: 'x' })).toMatchObject({ reason: 'immutable' });
    expect(checkBind({ ...base, referrerUserId: 'b' })).toMatchObject({ reason: 'self' });
    expect(checkBind({ ...base, inviteeFundingSources: ['srcA'] })).toMatchObject({ reason: 'shared_funding_source' });
    expect(checkBind({ ...base, walletsInteractedOnchain: true })).toMatchObject({ reason: 'onchain_interaction' });
    expect(checkBind({ ...base, referrerAncestry: ['b'] })).toMatchObject({ reason: 'circular' });
    // depth-2 cycle A→B→C→A: invitee 'b' appears deeper in the referrer's chain
    expect(checkBind({ ...base, referrerAncestry: ['c', 'b'] })).toMatchObject({ reason: 'circular' });
    expect(checkBind({ ...base, referrerAncestry: ['c', 'd'] })).toEqual({ ok: true });
  });

  it('first payout waits 7 held days', () => {
    const day = 86_400_000;
    expect(firstPayoutEligible(0, 6.9 * day)).toBe(false);
    expect(firstPayoutEligible(0, 7 * day)).toBe(true);
  });
});

// ------------------------------------------------------------------ TWAP §1.3
describe('TWAP planning (§1.3, §4.3, §5)', () => {
  it('0.5% hard rule: $1,000 vs $13,560 reserve → 15 tranches', () => {
    const p = planTwap(1000, 13_560, 600);
    expect(p.maxTrancheUsd).toBeCloseTo(67.8);
    expect(p.nTranches).toBe(15);
    expect(p.intervalS).toBe(40); // max(30, 600/15)
    expect(planTwap(1000, 13_560, 300).intervalS).toBe(30); // deposit horizon floors at 30s
  });
  it('re-reads reserve each tranche; small amounts fit one tranche', () => {
    expect(nextTrancheUsd(1000, 13_560)).toBeCloseTo(67.8);
    expect(nextTrancheUsd(50, 13_560)).toBe(50);
  });
  it('randomization stays within ±15% size / ±30% interval', () => {
    const lo = randomizeTranche(100, 60, 0, 0);
    const hi = randomizeTranche(100, 60, 1, 1);
    expect(lo.trancheUsd).toBeCloseTo(85);
    expect(hi.trancheUsd).toBeCloseTo(115);
    expect(lo.intervalS).toBeCloseTo(42);
    expect(hi.intervalS).toBeCloseTo(78);
  });
  it('the 0.5% hard rule beats upward jitter on a cap-sized tranche', () => {
    const cap = 13_560 * 0.005; // 67.8
    const r = randomizeTranche(cap, 60, 1, 0.5, 13_560); // +15% jitter requested
    expect(r.trancheUsd).toBeCloseTo(cap); // clamped — never breaches §1.3
  });
  it('dynamic deposit cap = 2% of reserve (§5)', () => {
    expect(depositCapUsd(13_560)).toBeCloseTo(271.2);
  });
  it('a plan beyond MAX_TRANCHES throws instead of grinding for days', () => {
    expect(() => planTwap(1_000, 10, 600)).toThrow(/MAX_TRANCHES/); // $0.05 tranches
    expect(planTwap(240 * 67.8, 13_560, 600).nTranches).toBe(240); // at the cap: ok
  });
  it('withdraw REX cascade: user units → treasury → market residual (§4.3)', () => {
    const r = withdrawRexSources(100, TOKENS(500_000), TOKENS(300_000), 0.0002, REX_BASE);
    expect(r.fromUserUnits).toBe(TOKENS(500_000)); // direct transfer, zero AMM
    expect(r.fromTreasuryUnits).toBe(TOKENS(300_000)); // $60 of treasury at TWAP-30
    expect(r.residualUsd).toBeCloseTo(40); // only this hits the market
    const covered = withdrawRexSources(50, 0n, TOKENS(300_000), 0.0002, REX_BASE);
    expect(covered.residualUsd).toBe(0);
    expect(covered.fromTreasuryUnits).toBe(TOKENS(250_000));
  });
});

// ------------------------------------------------------------- deposits §2.2
describe('deposit state machine (§1.1, §2.2)', () => {
  const row = {
    userId: 'u', mint: 'So11111111111111111111111111111111111111112',
    amountRaw: 1_000_000_000n, txSignature: 'sig1', slot: 1, blockTimeMs: 0,
  };
  it('tx_signature is idempotent — the same signature never credits twice', () => {
    const t = new DepositTracker();
    expect(t.register(row)).not.toBeNull();
    expect(t.register(row)).toBeNull();
  });
  it('only legal transitions; HL_CREDITED gates ACTIVE', () => {
    const t = new DepositTracker();
    t.register(row);
    t.advance('sig1', 'SWAPPING_USDC', 1, 'h1');
    t.advance('sig1', 'BRIDGING_CCTP', 2, 'h2');
    expect(() => t.advance('sig1', 'ACTIVE', 3, null)).toThrow(/illegal/);
    t.advance('sig1', 'ARB_RECEIVED', 3, 'h3');
    t.advance('sig1', 'HL_DEPOSIT_SENT', 4, 'h4');
    t.advance('sig1', 'HL_CREDITED', 5, null); // via clearinghouseState polling
    const done = t.advance('sig1', 'ACTIVE', 6, null);
    expect(done.history.map((h) => h.state)).toContain('HL_CREDITED');
    expect(canTransition('ACTIVE', 'PENDING_SOL_CONFIRM')).toBe(false);
  });
  it('the REX leg advances independently — either leg can fail without the other', () => {
    const t = new DepositTracker();
    t.register(row);
    // rex leg completes while the trade leg is still bridging
    t.advanceRex('sig1', 'SWAPPING_REX', 1, 'r1');
    t.advance('sig1', 'SWAPPING_USDC', 1, 'h1');
    const r = t.advanceRex('sig1', 'REX_SETTLED', 2, 'r2');
    expect(r.rexLeg).toBe('REX_SETTLED');
    expect(r.tradeLeg).toBe('SWAPPING_USDC');
    // trade leg parks in ALERT after 5 failures; rex leg stays settled
    for (let i = 0; i < MAX_RETRIES; i++) t.recordFailure('sig1', i, 'trade');
    expect(t.get('sig1')!.tradeLeg).toBe('ALERT');
    expect(t.get('sig1')!.rexLeg).toBe('REX_SETTLED');
  });
  it('5 failures park the leg in ALERT with exponential backoff before', () => {
    const t = new DepositTracker();
    t.register(row);
    let last: ReturnType<DepositTracker['recordFailure']> | null = null;
    for (let i = 0; i < MAX_RETRIES; i++) last = t.recordFailure('sig1', i);
    expect(last!.state).toBe('ALERT');
    expect(last!.nextRetryInMs).toBeNull();
    expect(backoffMs(1)).toBe(10_000);
    expect(backoffMs(2)).toBe(20_000);
  });
  it('sub-5-USDC deposits buffer until the minimum accumulates', () => {
    const t = new DepositTracker();
    expect(t.bufferOrRelease('u', 3)).toBe(0);
    expect(t.bufferOrRelease('u', 1.5)).toBe(0);
    expect(t.bufferedUsdc('u')).toBe(4.5);
    expect(t.bufferOrRelease('u', 1)).toBe(5.5); // crosses 5 → releases ALL
    expect(t.bufferedUsdc('u')).toBe(0);
  });
});

// --------------------------------------------------------------- mirror §3.4
describe('target-position mirror (§3.4)', () => {
  it('scales by leader exposure and factor_exposicion', () => {
    // leader: 1 BTC on $100k equity; pool $1M, factor 1 → 10 BTC target
    expect(targetPositionSize(1, 100_000, 1_000_000)).toBe(10);
    expect(targetPositionSize(1, 100_000, 1_000_000, 0.5)).toBe(5); // de-leverage knob
  });
  it('emits the DELTA, skipping below the $10 HL floor', () => {
    expect(mirrorDelta('BTC', 10, 9.9, 60_000)).toEqual({ coin: 'BTC', deltaSize: expect.closeTo(0.1) });
    expect(mirrorDelta('PEPE', 1000, 999.9, 0.00001)).toBeNull(); // $0.000001 delta
    expect(mirrorDelta('BTC', 5, 5.0001, 60_000)).toBeNull(); // $6 < $10
  });
  it('leader equity requires ALL clearinghouses (§3.4/§3.2)', () => {
    const full: Record<string, number> = {};
    for (const d of HL_DEXES) full[d] = 10;
    expect(leaderEquity(full)).toBe(10 * HL_DEXES.length);
    const bad = { ...full };
    delete bad['para'];
    expect(() => leaderEquity(bad)).toThrow(/para/);
  });
});

// ----------------------------------------------------------------- utilities
describe('unit conversion is floor-exact into the bigint ledger', () => {
  it('usdToRexUnits floors and rejects nonsense', () => {
    expect(usdToRexUnits(1, 0.0001)).toBe(TOKENS(10_000));
    expect(usdToRexUnits(0, 0.0001)).toBe(0n);
    expect(usdToRexUnits(1, 0)).toBe(0n);
  });
});

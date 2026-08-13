// M6.6 — withdrawal orchestration: NAV-fair burn, stream-A+B settlement,
// waterfall sourcing, and the token-2022 delivery ix builders.

import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { FundLedger, REX_BASE, sharesOf, unitsOf } from '../src/fund/index.js';
import { FundStore } from '../src/fund/store.js';
import {
  computeWithdraw,
  executeWithdrawal,
  type WithdrawDeps,
} from '../src/fund/withdrawExec.js';
import { ata2022, createAtaIdempotentIx, transferRexCheckedIx } from '../src/fund/rexTransfer.js';
import { TOKEN_PROGRAM_2022 } from '../src/fund/pumpswap.js';

const TOKENS = (n: number) => BigInt(n) * REX_BASE;
const P30 = 0.0002; // TWAP-30 price used across tests

function mkWorld(over: Partial<WithdrawDeps> = {}) {
  const store = new FundStore(':memory:');
  store.ensureUser('alice', 1);
  const ledger = new FundLedger();
  // alice: $100 at nav 1.0 → 100 shares; 1M REX units bought at $0.0001236
  ledger.creditDeposit('alice', 100, 0, 0.0001236);
  ledger.creditRexUnits('alice', TOKENS(1_000_000), 0.0001236);
  ledger.treasuryUnits = TOKENS(200_000);
  store.saveLedger(ledger);
  store.enqueueWithdrawal('w1', 'alice', null, 1);

  const calls: string[] = [];
  const deps: WithdrawDeps = {
    ledger,
    store,
    nowMs: () => 7,
    // equity $150 → nav 1.5; plenty of free margin (no reductions needed)
    fundState: async () => ({ equity: 150, freeMarginUsd: 200, positions: [] }),
    reducePositions: async () => void calls.push('reduce'),
    bridgeBackUsd: async (usd) => void calls.push(`bridge:${usd.toFixed(2)}`),
    rexTwap30Usd: async () => P30,
    referrerOf: () => null,
    marketBuyRex: async (usd, onRemaining) => {
      calls.push(`buy:${usd.toFixed(2)}`);
      onRemaining(0);
      return {
        totalUnits: BigInt(Math.floor((usd / P30) * Number(REX_BASE))),
        spentUsd: usd,
        tranches: [],
        alert: null,
      };
    },
    deliverRexUnits: async (units) => {
      calls.push(`deliver:${units}`);
      return { sig: 'DELIVER_SIG' };
    },
    ...over,
  };
  return { deps, ledger, store, calls };
}

describe('computeWithdraw', () => {
  it('charges the 30% stream-A fee per lot over its own mark', () => {
    const { ledger } = mkWorld();
    const c = computeWithdraw(ledger, 'alice', 1.5);
    expect(c.shares).toBeCloseTo(100, 9);
    expect(c.grossUsd).toBeCloseTo(150, 9);
    expect(c.feeUsd).toBeCloseTo(15, 9); // 30% × ($150−$100)
    expect(c.netTradingUsd).toBeCloseTo(135, 9);
  });

  it('refuses a dead-book nav', () => {
    const { ledger } = mkWorld();
    expect(() => computeWithdraw(ledger, 'alice', 0)).toThrow(/ops path/);
  });
});

describe('executeWithdrawal', () => {
  it('full flow: burn at nav, settle both streams, waterfall, deliver — books consistent', async () => {
    const { deps, ledger, store, calls } = mkWorld();
    const res = await executeWithdrawal(deps, 'w1', 'alice');

    // alice fully exited; the $15 stream-A fee is COLLECTED as platform shares
    // (10 shares @ post-close nav 1.5), not leaked to remaining holders.
    expect(sharesOf(ledger.user('alice'))).toBe(0);
    expect(sharesOf(ledger.user('__platform__'))).toBeCloseTo(10, 9); // $15 / 1.5
    expect(ledger.totalShares).toBeCloseTo(10, 9);
    expect(calls).toContain('bridge:135.00');

    // stream-B settlement at P30: profit = 1M × (0.0002−0.0001236) = $76.4
    // fee $22.92 → 114,600 tokens to treasury (the §7.4 table, exactly)
    expect(unitsOf(ledger.user('alice'))).toBe(0n); // everything delivered
    // Waterfall sees treasury AFTER the B-fee landed: 200,000 + 114,600 =
    // 314,600 tokens = $62.92 at P30 → residual $72.08 bought on market.
    const ownAfterFee = TOKENS(885_400);
    const treasuryServed = TOKENS(314_600);
    const treasuryUsd = (Number(treasuryServed) / Number(REX_BASE)) * P30; // $62.92
    const residualUsd = 135 - treasuryUsd; // $72.08
    const residualUnits = BigInt(Math.floor((residualUsd / P30) * Number(REX_BASE)));
    expect(res.deliveredUnits).toBe(ownAfterFee + treasuryServed + residualUnits);
    expect(calls.find((c) => c.startsWith('buy:'))).toBe(`buy:${residualUsd.toFixed(2)}`);

    // treasury fully served into the withdrawal (sold to the user at oracle
    // price — never into the pool)
    expect(ledger.treasuryUnits).toBe(0n);
    // terminal state + persistence
    expect(store.pendingWithdrawals()).toEqual([]);
    expect(res.deliverSig).toBe('DELIVER_SIG');
    const back = store.loadLedger();
    expect(back.treasuryUnits).toBe(0n);
  });

  it('records BOTH referrer streams (A in USD, B in units) at withdraw settlement', async () => {
    const { deps, store } = mkWorld({ referrerOf: () => 'carol' });
    store.ensureUser('carol', 2);
    await executeWithdrawal(deps, 'w1', 'alice');
    const rows = store.db
      .prepare('SELECT referrer_user_id, stream, profit_usd, units_rex FROM referral_earnings ORDER BY stream')
      .all() as Array<{ referrer_user_id: string; stream: string; profit_usd: number; units_rex: string }>;
    expect(rows.map((r) => r.stream)).toEqual(['A', 'B']);
    // stream A: stores the invitee's GROSS profit ($15 fee ÷ 30% = $50) so the
    // epoch consumer's `× PERF_RATE × (5/30)` yields the referrer's $2.50 share
    // (units 0 → paid via the weekly batch buy). Storing the pre-discounted
    // share here was the ~20× double-discount bug (#3).
    const a = rows.find((r) => r.stream === 'A')!;
    expect(a.referrer_user_id).toBe('carol');
    expect(a.profit_usd).toBeCloseTo(15 / 0.3, 9); // $50 gross → consumer pays $2.50
    expect(BigInt(a.units_rex)).toBe(0n);
    // stream B: units_fee × 5/30 = 114,600 × 1/6 = 19,100 tokens
    const b = rows.find((r) => r.stream === 'B')!;
    expect(BigInt(b.units_rex)).toBe(TOKENS(19_100));
  });

  it('reduces positions only for the shortfall and re-marks nav post-close', async () => {
    const seq: string[] = [];
    const states = [
      { equity: 150, freeMarginUsd: 10, positions: [{ coin: 'ETH', size: 0.05, price: 3000 }] },
      { equity: 148, freeMarginUsd: 200, positions: [] }, // $2 slippage post-close
    ];
    const { deps, calls } = mkWorld({
      fundState: async () => states[Math.min(seq.length, 1)]!,
      reducePositions: async (red) => {
        seq.push('reduced');
        expect(red[0]!.coin).toBe('ETH');
        expect(red[0]!.reduceSize).toBeGreaterThan(0);
      },
    });
    await executeWithdrawal(deps, 'w1', 'alice');
    // slippage → nav 1.48 → net drops to 30%-adjusted of the LOWER nav:
    // gross 148, fee 30%×48 = 14.4, net 133.6 — withdrawer absorbs it
    expect(calls).toContain('bridge:133.60');
    expect(seq).toEqual(['reduced']);
  });

  it('a parked residual TWAP aborts loudly instead of under-delivering', async () => {
    const { deps } = mkWorld({
      marketBuyRex: async () => ({ totalUnits: 0n, spentUsd: 0, tranches: [], alert: 'parked' }),
    });
    await expect(executeWithdrawal(deps, 'w1', 'alice')).rejects.toThrow(/parked/);
  });

  // A REX-only account is the LIVE mainnet path (FUND_REX_ONLY=1): no trading
  // shares, so navPerShare=1, no stream-A burn, no bridge — delivery is the only
  // money action. This pins CRIT-1 (deliver BEFORE persisting the burn) + CRIT-2
  // (roll back in-memory on any throw) so a delivery failure never zeroes a user
  // with nothing delivered.
  function mkRexOnly(over: Partial<WithdrawDeps> = {}) {
    const store = new FundStore(':memory:');
    store.ensureUser('bob', 3);
    const ledger = new FundLedger();
    ledger.creditRexUnits('bob', TOKENS(1_000_000), 0.0001236); // REX-only, no shares
    ledger.treasuryUnits = TOKENS(200_000);
    store.saveLedger(ledger);
    store.enqueueWithdrawal('wr', 'bob', null, 1);
    const deps: WithdrawDeps = {
      ledger,
      store,
      nowMs: () => 7,
      fundState: async () => ({ equity: 0, freeMarginUsd: 0, positions: [] }),
      reducePositions: async () => {},
      bridgeBackUsd: async () => {},
      rexTwap30Usd: async () => P30,
      referrerOf: () => null,
      marketBuyRex: async (usd, on) => {
        on(0);
        return { totalUnits: 0n, spentUsd: usd, tranches: [], alert: null };
      },
      deliverRexUnits: async () => ({ sig: 'OK' }),
      ...over,
    };
    return { deps, ledger, store };
  }

  it('CRIT-1/CRIT-2: a delivery failure does NOT burn the ledger (custody preserved, retryable)', async () => {
    const { deps, ledger, store } = mkRexOnly({
      deliverRexUnits: async () => {
        throw new Error('rex-vault out of SOL for delivery');
      },
    });
    const unitsBefore = unitsOf(ledger.user('bob')); // 1M
    const treasuryBefore = ledger.treasuryUnits; // 200k

    await expect(executeWithdrawal(deps, 'wr', 'bob')).rejects.toThrow(/out of SOL/);

    // in-memory ledger unchanged — no half-applied corruption (CRIT-2)
    expect(unitsOf(ledger.user('bob'))).toBe(unitsBefore);
    expect(ledger.treasuryUnits).toBe(treasuryBefore);
    // persisted ledger unchanged — nothing burned before delivery (CRIT-1)
    const back = store.loadLedger();
    expect(unitsOf(back.user('bob'))).toBe(unitsBefore);
    expect(back.treasuryUnits).toBe(treasuryBefore);
    // NOT terminal-zeroed with nothing delivered → still retryable
    expect(store.pendingWithdrawals().map((w) => w.id)).toContain('wr');
  });

  it('REX-only happy path delivers the user units and persists the burn AFTER delivery', async () => {
    const order: string[] = [];
    const { deps, ledger, store } = mkRexOnly({
      deliverRexUnits: async (u) => {
        order.push(`deliver:${u}`);
        // at delivery time the burn must NOT yet be on disk (deliver-then-persist)
        expect(unitsOf(store.loadLedger().user('bob'))).toBe(TOKENS(1_000_000));
        return { sig: 'OK' };
      },
    });
    const res = await executeWithdrawal(deps, 'wr', 'bob');
    // stream-B fee 11.46% → 885,400 own units delivered (treasury not needed at netTradingUsd=0)
    expect(res.deliveredUnits).toBe(TOKENS(885_400));
    expect(unitsOf(ledger.user('bob'))).toBe(0n);
    expect(unitsOf(store.loadLedger().user('bob'))).toBe(0n); // burn persisted post-delivery
    expect(store.pendingWithdrawals()).toEqual([]);
  });
});

describe('rexTransfer ix builders (token-2022)', () => {
  const mint = new PublicKey('So11111111111111111111111111111111111111112'); // placeholder key
  const owner = PublicKey.unique();
  const payer = PublicKey.unique();

  it('ATA derives under the 2022 program and CreateIdempotent is discriminator 1', () => {
    const ix = createAtaIdempotentIx(payer, owner, mint);
    expect(ix.data).toEqual(Buffer.from([1]));
    expect(ix.keys[1]!.pubkey.equals(ata2022(owner, mint))).toBe(true);
    expect(ix.keys[5]!.pubkey.toBase58()).toBe(TOKEN_PROGRAM_2022);
  });

  it('TransferChecked encodes ix 12 + u64 amount + decimals 6', () => {
    const ix = transferRexCheckedIx(PublicKey.unique(), mint, PublicKey.unique(), owner, 1_234_567n);
    expect(ix.programId.toBase58()).toBe(TOKEN_PROGRAM_2022);
    expect(ix.data[0]).toBe(12);
    expect(ix.data.readBigUInt64LE(1)).toBe(1_234_567n);
    expect(ix.data[9]).toBe(6);
    expect(ix.keys[3]!.isSigner).toBe(true); // authority signs
  });
});

// 2026-08-12 — the buffered trade half (sub-$5, waiting for the HL minimum) is
// the USER'S money: withdraw-all must claw it back and pay it in $REX. Without
// this, a user whose only copy money is buffered gets "nothing to withdraw"
// and the funds sit in the ops ATA forever unless they deposit again.
describe('executeWithdrawal — buffered USDC clawback', () => {
  it('adds the buffer to the REX conversion and clears it exactly once', async () => {
    let buffer = 4.35;
    const { deps, calls, store } = mkWorld({
      bufferedUsd: () => buffer,
      clearBuffer: () => void (buffer = 0),
    });
    const r = await executeWithdrawal(deps, 'w1', 'alice');
    expect(r.deliverSig).toBe('DELIVER_SIG');
    // netTrading $135 leaves HL (bridge) — the buffer does NOT bridge (it is
    // already on Solana) but DOES enter the conversion (market buy residual).
    expect(calls.find((c) => c.startsWith('bridge:'))).toBe('bridge:135.00');
    const buy = calls.find((c) => c.startsWith('buy:'));
    // residual = (135 + 4.35) − userUnits − treasury value; just assert the
    // buffer moved the buy by exactly its amount vs a no-buffer run.
    const { deps: deps0, calls: calls0 } = mkWorld();
    await executeWithdrawal(deps0, 'w1', 'alice');
    const buy0 = calls0.find((c) => c.startsWith('buy:'));
    expect(Number(buy!.slice(4)) - Number(buy0!.slice(4))).toBeCloseTo(4.35, 6);
    expect(buffer).toBe(0); // cleared with the persist
    expect(store.getKv('wd_deliver:w1')).toContain('done:');
  });

  it('a user whose ONLY funds are buffered can still withdraw them', async () => {
    const store = new FundStore(':memory:');
    store.ensureUser('bob', 2);
    const ledger = new FundLedger();
    store.saveLedger(ledger);
    store.enqueueWithdrawal('w2', 'bob', null, 1);
    let buffer = 4.35;
    const calls: string[] = [];
    const deps: WithdrawDeps = {
      ledger,
      store,
      nowMs: () => 7,
      fundState: async () => ({ equity: 0, freeMarginUsd: 0, positions: [] }),
      reducePositions: async () => undefined,
      bridgeBackUsd: async () => void calls.push('bridge'),
      rexTwap30Usd: async () => P30,
      referrerOf: () => null,
      marketBuyRex: async (usd) => {
        calls.push(`buy:${usd.toFixed(2)}`);
        return { totalUnits: BigInt(Math.floor((usd / P30) * Number(REX_BASE))), spentUsd: usd, tranches: [], alert: null };
      },
      deliverRexUnits: async (units) => {
        calls.push(`deliver:${units}`);
        return { sig: 'SIG_BOB' };
      },
      bufferedUsd: () => buffer,
      clearBuffer: () => void (buffer = 0),
    };
    const r = await executeWithdrawal(deps, 'w2', 'bob');
    expect(calls.find((c) => c.startsWith('buy:'))).toBe('buy:4.35');
    expect(calls).not.toContain('bridge'); // nothing on HL to bridge
    expect(r.deliveredUnits).toBeGreaterThan(0n);
    expect(buffer).toBe(0);
  });

  it('a failed delivery does NOT clear the buffer (retry pays it in full)', async () => {
    let buffer = 4.35;
    const { deps } = mkWorld({
      bufferedUsd: () => buffer,
      clearBuffer: () => void (buffer = 0),
      deliverRexUnits: async () => {
        throw new Error('vault out of fee SOL');
      },
    });
    await expect(executeWithdrawal(deps, 'w1', 'alice')).rejects.toThrow(/fee SOL/);
    expect(buffer).toBeCloseTo(4.35, 9); // untouched — retry withdraws it all
  });
});

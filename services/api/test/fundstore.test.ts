// M6.1 — FundStore persistence: exact round-trips (bigint units as strings),
// restart-safe deposit dedup, DB-level referrer immutability, and the §7.6
// all-or-nothing epoch commit.

import { describe, expect, it } from 'vitest';
import { FundStore } from '../src/fund/store.js';
import {
  DepositTracker,
  FundLedger,
  crystallizeEpoch,
  sharesOf,
  unitsOf,
  REX_BASE,
  type DepositRow,
  type TradeLegState,
  type RexLegState,
} from '../src/fund/index.js';

const mem = () => new FundStore(':memory:');
const TOKENS = (n: number) => BigInt(n) * REX_BASE;

describe('users + HD deposit index', () => {
  it('allocates monotonic unique deposit_index and is idempotent per user', () => {
    const s = mem();
    const a = s.ensureUser('alice', 1000);
    const b = s.ensureUser('bob', 1001);
    const a2 = s.ensureUser('alice', 2000);
    expect(a.deposit_index).toBe(0);
    expect(b.deposit_index).toBe(1);
    expect(a2.deposit_index).toBe(0); // no re-allocation, no created_at clobber
    expect(a2.created_at_ms).toBe(1000);
  });

  it('referrer_user_id is immutable AT THE DB LEVEL once set', () => {
    const s = mem();
    s.ensureUser('alice', 1);
    s.bindReferrer('alice', 'carol');
    expect(() => s.bindReferrer('alice', 'mallory')).toThrow(/immutable/);
    expect(() =>
      s.db.prepare('UPDATE users SET referrer_user_id = NULL WHERE user_id = ?').run('alice'),
    ).toThrow(/immutable/); // unsetting is also a change
    expect(s.getUser('alice')!.referrer_user_id).toBe('carol');
  });

  it('markFunded is first-write-wins (binding timestamp for §7.7 hold window)', () => {
    const s = mem();
    s.ensureUser('alice', 1);
    s.markFunded('alice', 5000);
    s.markFunded('alice', 9000);
    expect(s.getUser('alice')!.funded_at_ms).toBe(5000);
  });
});

describe('ledger snapshot round-trip', () => {
  it('preserves lots, unit lots (bigint-exact), totalShares and treasury', () => {
    const s = mem();
    const ledger = new FundLedger();
    ledger.creditDeposit('alice', 100, 0, 0.0001236); // bootstrap nav=1
    ledger.creditDeposit('bob', 50, 150, 0.0001236); // nav=150/100=1.5 → new mark
    ledger.creditRexUnits('alice', TOKENS(1_000_000), 0.0001236);
    ledger.creditRexUnits('alice', 123n, 0.0002); // second lot, distinct mark, dust units
    ledger.transferUnits('alice', TOKENS(1000), 'toTreasury');
    s.saveLedger(ledger);

    const back = s.loadLedger();
    expect(back.totalShares).toBeCloseTo(ledger.totalShares, 12);
    expect(back.treasuryUnits).toBe(TOKENS(1000));
    expect(sharesOf(back.user('alice'))).toBeCloseTo(sharesOf(ledger.user('alice')), 12);
    expect(sharesOf(back.user('bob'))).toBeCloseTo(sharesOf(ledger.user('bob')), 12);
    expect(unitsOf(back.user('alice'))).toBe(unitsOf(ledger.user('alice')));
    // marks survive exactly (they are the fee base — approximate marks re-tax)
    expect(back.user('bob').lots.map((l) => l.hwmNav)).toEqual(
      ledger.user('bob').lots.map((l) => l.hwmNav),
    );
    expect(back.user('alice').unitLots.map((l) => l.hwmPrice)).toEqual(
      ledger.user('alice').unitLots.map((l) => l.hwmPrice),
    );
  });

  it('save is a full replace — stale rows from a previous snapshot cannot leak', () => {
    const s = mem();
    const l1 = new FundLedger();
    l1.creditDeposit('alice', 100, 0, 1);
    s.saveLedger(l1);
    const l2 = new FundLedger();
    l2.creditDeposit('bob', 10, 0, 1);
    s.saveLedger(l2);
    const back = s.loadLedger();
    expect(sharesOf(back.user('alice'))).toBe(0);
    expect(sharesOf(back.user('bob'))).toBeCloseTo(10, 12);
    expect(back.totalShares).toBeCloseTo(10, 12);
  });
});

describe('deposit tracker persistence (restart-safe §1.1 dedup)', () => {
  const baseRow = {
    userId: 'alice',
    mint: 'So11111111111111111111111111111111111111112',
    amountRaw: 11_000_000n,
    txSignature: 'SIG1',
    slot: 42,
    blockTimeMs: 1_000,
  };

  it('round-trips rows, histories, retries and buffers; dedup survives restart', () => {
    const s = mem();
    const t = new DepositTracker();
    const row = t.register(baseRow)!;
    s.insertDeposit(row);

    t.advance('SIG1', 'SWAPPING_USDC', 2_000, 'h1');
    s.updateDeposit(row, row.history.at(-1)!);
    t.advanceRex('SIG1', 'SWAPPING_REX', 2_100, 'h2');
    s.updateDeposit(row, row.history.at(-1)!);
    const fail = t.recordFailure('SIG1', 3_000, 'trade');
    expect(fail.nextRetryInMs).not.toBeNull();
    s.updateDeposit(row);
    const sent = t.bufferOrRelease('alice', 3);
    expect(sent).toBe(0);
    s.saveBuffer('alice', t.bufferedUsdc('alice'));

    const t2 = s.loadTracker();
    expect(t2.register(baseRow)).toBeNull(); // idempotency across restart
    const r2 = t2.get('SIG1')!;
    expect(r2.tradeLeg).toBe('SWAPPING_USDC');
    expect(r2.rexLeg).toBe('SWAPPING_REX');
    expect(r2.retries).toBe(1);
    expect(r2.amountRaw).toBe(11_000_000n);
    expect(r2.history.map((h) => h.state)).toEqual(row.history.map((h) => h.state));
    expect(t2.bufferedUsdc('alice')).toBe(3);
    // FSM still enforces legality on the rehydrated row
    expect(() => t2.advance('SIG1', 'ACTIVE', 4_000, null)).toThrow(/illegal/);
    expect(t2.bufferOrRelease('alice', 2.5)).toBeCloseTo(5.5, 9); // ≥5 releases
  });

  it('insertDeposit enforces the unique signature at the DB layer too', () => {
    const s = mem();
    const t = new DepositTracker();
    const row = t.register(baseRow)!;
    s.insertDeposit(row);
    expect(() => s.insertDeposit(row)).toThrow(); // PRIMARY KEY violation
  });

  // HIGH-1 — a crash during capture (marker still '1', leg still
  // PENDING_SOL_CONFIRM) must be PARKED in ALERT + rex_recover, not left to
  // silently strand the swept SOL. A completed capture (marker 'done') must be
  // left untouched.
  it('recoverStuckDeposits parks a crashed capture (dangling marker) and spares a clean one', () => {
    const s = mem();
    const t = new DepositTracker();
    const crashed = t.register({ ...baseRow, txSignature: 'CAP_CRASH' })!;
    const clean = t.register({ ...baseRow, userId: 'bob', txSignature: 'CAP_OK' })!;
    s.insertDeposit(crashed);
    s.insertDeposit(clean);
    s.setKv('capturing:CAP_CRASH', '1'); // died mid-capture
    s.setKv('capturing:CAP_OK', 'done'); // capture window closed cleanly

    const { rex } = s.recoverStuckDeposits();
    expect(rex).toContain('CAP_CRASH');
    expect(rex).not.toContain('CAP_OK');

    const t2 = s.loadTracker();
    expect(t2.get('CAP_CRASH')!.rexLeg).toBe('ALERT');
    expect(t2.get('CAP_OK')!.rexLeg).toBe('PENDING_SOL_CONFIRM');
    expect(s.kv('rex_recover:CAP_CRASH')).toMatch(/reconcile/);
  });
});

describe('epoch commit (§7.6 transactional) + referral earnings', () => {
  it('commits ledger + earnings + epoch mark atomically and is idempotent', () => {
    const s = mem();
    const ledger = new FundLedger();
    ledger.creditDeposit('alice', 100, 0, 1); // nav 1.0 entry
    ledger.creditRexUnits('alice', TOKENS(1_000_000), 0.0001236);
    // price + nav rise → both streams charge
    const res = crystallizeEpoch(
      ledger,
      '2026-W32',
      2.0,
      0.0002,
      (u) => (u === 'alice' ? 'carol' : null),
      () => false,
    );
    expect(res.entries.length).toBeGreaterThan(0);

    s.commitEpoch('2026-W32', 2.0, 0.0002, 999, ledger, [
      {
        referrerUserId: 'carol',
        inviteeUserId: 'alice',
        stream: 'B',
        profitUsd: 76.4,
        unitsRex: TOKENS(19_100),
      },
    ]);
    expect(s.epochCompleted('2026-W32')).toBe(true);
    // re-running the same epoch throws BEFORE any write
    expect(() => s.commitEpoch('2026-W32', 2.1, 0.00021, 1000, ledger, [])).toThrow(/already/);
    // marks landed on disk
    const back = s.loadLedger();
    expect(back.user('alice').lots.every((l) => l.hwmNav === 2.0)).toBe(true);
    expect(back.user('alice').unitLots.every((l) => l.hwmPrice === 0.0002)).toBe(true);
  });

  it('a failing earning row aborts the WHOLE commit (no half-advanced HWMs on disk)', () => {
    const s = mem();
    const before = new FundLedger();
    before.creditDeposit('alice', 100, 0, 1);
    s.saveLedger(before); // disk state: mark 1.0

    const mutated = new FundLedger();
    mutated.creditDeposit('alice', 100, 0, 1);
    mutated.setLots('alice', [{ shares: 100, hwmNav: 2.0 }]); // pretend crystallized
    const badEarning = {
      referrerUserId: 'carol',
      inviteeUserId: 'alice',
      stream: 'X' as 'A', // violates CHECK(stream IN ('A','B'))
      profitUsd: 1,
      unitsRex: 1n,
    };
    expect(() => s.commitEpoch('2026-W33', 2.0, 0.0002, 1, mutated, [badEarning])).toThrow();
    expect(s.epochCompleted('2026-W33')).toBe(false);
    const back = s.loadLedger();
    expect(back.user('alice').lots[0]!.hwmNav).toBe(1.0); // disk untouched
  });

  it('recordReferralEarning is idempotent per (invitee, epoch, stream)', () => {
    const s = mem();
    const e = {
      referrerUserId: 'carol',
      inviteeUserId: 'alice',
      epochId: '2026-W32',
      stream: 'A' as const,
      profitUsd: 10,
      unitsRex: 5n,
      nowMs: 1,
    };
    expect(s.recordReferralEarning(e)).toBe(true);
    expect(s.recordReferralEarning({ ...e, profitUsd: 999 })).toBe(false); // ignored, not overwritten
  });
});

describe('withdrawal queue persistence (§4.1 FIFO)', () => {
  it('orders strictly by seq and hides terminal states', () => {
    const s = mem();
    s.enqueueWithdrawal('w1', 'alice', 10, 1);
    s.enqueueWithdrawal('w2', 'bob', null, 2);
    s.setWithdrawalState('w1', 'DONE');
    const pending = s.pendingWithdrawals();
    expect(pending.map((w) => w.id)).toEqual(['w2']);
  });
});

describe('recoverStuckDeposits — boot crash-recovery (REX CRIT-2 + trade C2)', () => {
  function insertAt(s: FundStore, sig: string, trade: TradeLegState, rex: RexLegState): void {
    const row: DepositRow = {
      userId: `u_${sig}`,
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 1_000_000n,
      txSignature: sig,
      slot: 1,
      blockTimeMs: 1,
      tradeLeg: trade,
      rexLeg: rex,
      history: [
        { leg: 'trade', state: trade, atMs: 1, txHash: `burn_${sig}` },
        { leg: 'rex', state: rex, atMs: 1, txHash: null },
      ],
      retries: 0,
      rexRetries: 0,
    };
    s.ensureUser(row.userId, 1);
    s.insertDeposit(row);
  }
  const legs = (s: FundStore, sig: string) =>
    s.db.prepare('SELECT trade_leg, rex_leg FROM deposits WHERE tx_signature = ?').get(sig) as {
      trade_leg: string;
      rex_leg: string;
    };

  it('parks in-flight legs in ALERT with a recover pointer; leaves terminal legs untouched', () => {
    const s = mem();
    insertAt(s, 'A', 'BRIDGING_CCTP', 'REX_SETTLED'); // trade in-flight (USDC burned)
    insertAt(s, 'B', 'PENDING_SOL_CONFIRM', 'SWAPPING_REX'); // rex in-flight
    insertAt(s, 'C', 'ACTIVE', 'REX_SETTLED'); // fully done — must be untouched
    insertAt(s, 'D', 'HL_CREDITED', 'REX_SETTLED'); // trade in-flight (credited, shares pending)
    insertAt(s, 'E', 'ALERT', 'ALERT'); // already alerted — no double-processing

    const res = s.recoverStuckDeposits();

    expect(res.trade.sort()).toEqual(['A', 'D']);
    expect(res.rex).toEqual(['B']);
    // in-flight → ALERT
    expect(legs(s, 'A').trade_leg).toBe('ALERT');
    expect(legs(s, 'D').trade_leg).toBe('ALERT');
    expect(legs(s, 'B').rex_leg).toBe('ALERT');
    // terminal/other legs preserved exactly
    expect(legs(s, 'A').rex_leg).toBe('REX_SETTLED');
    expect(legs(s, 'B').trade_leg).toBe('PENDING_SOL_CONFIRM');
    expect(legs(s, 'C')).toEqual({ trade_leg: 'ACTIVE', rex_leg: 'REX_SETTLED' });
    // recover pointers written (burn/mint hashes are in deposit_transitions)
    expect(s.getKv('trade_recover:A')).toMatch(/mid-BRIDGING_CCTP/);
    expect(s.getKv('trade_recover:D')).toMatch(/mid-HL_CREDITED/);
    expect(s.getKv('rex_recover:B')).toMatch(/SWAPPING_REX/);
    expect(s.getKv('trade_recover:C')).toBeNull();
  });

  it('is a no-op (empty result) when nothing is stuck', () => {
    const s = mem();
    insertAt(s, 'X', 'ACTIVE', 'REX_SETTLED');
    expect(s.recoverStuckDeposits()).toEqual({ rex: [], trade: [] });
    expect(legs(s, 'X')).toEqual({ trade_leg: 'ACTIVE', rex_leg: 'REX_SETTLED' });
  });
});

describe('M6.37 audit — reserve, sweep-pending, first-write referral, atomic withdraw-fee', () => {
  it('setPendingReferral is FIRST-WRITE-WINS (unauthenticated ?ref= cannot overwrite)', () => {
    const s = mem();
    s.ensureUser('victim', 1);
    s.setPendingReferral('victim', 'LEGIT_CODE'); // the invitee's real referrer
    s.setPendingReferral('victim', 'ATTACKER_CODE'); // hijack attempt — must be ignored
    expect(s.getPendingReferral('victim')).toBe('LEGIT_CODE');
    // clears normally at binding, then a fresh code can be parked again
    s.clearPendingReferral('victim');
    s.setPendingReferral('victim', 'NEW_CODE');
    expect(s.getPendingReferral('victim')).toBe('NEW_CODE');
  });

  it('pendingSweepUnits sums only OPEN (pending:) sweep markers', () => {
    const s = mem();
    s.setKv('fee_swept:backlog:2026-08-12-H0', 'pending:4050541352'); // in-flight
    s.setKv('fee_swept:backlog:2026-08-12-H1', '900000000:someSig'); // already completed
    s.setKv('fee_swept:epoch:x', 'pending:100000000'); // another in-flight
    expect(s.pendingSweepUnits()).toBe(4_050_541_352n + 100_000_000n);
  });

  it('parkedReferralAUnits round-trips the under-fill reserve', () => {
    const s = mem();
    expect(s.parkedReferralAUnits()).toBe(0n);
    s.setKv('ref_parked_a_units', '250000');
    expect(s.parkedReferralAUnits()).toBe(250_000n);
  });

  it('saveLedgerWithEarnings persists ledger AND earning rows in ONE call', () => {
    const s = mem();
    s.ensureUser('ref', 1);
    s.ensureUser('inv', 2);
    const ledger = new FundLedger();
    ledger.creditDeposit('inv', 100, 0, 0.0001236);
    ledger.transferUnits('inv', 0n, 'toTreasury');
    s.saveLedgerWithEarnings(ledger, [
      {
        referrerUserId: 'ref',
        inviteeUserId: 'inv',
        epochId: 'wd:W1',
        stream: 'B',
        profitUsd: 0,
        unitsRex: 500n,
        nowMs: 10,
      },
    ]);
    expect(s.unpaidReferralBUnits()).toBe(500n);
    expect(s.loadLedger().totalShares).toBeCloseTo(ledger.totalShares, 12);
  });

  it('recoverStuckDeposits re-parks a PENDING trade row that carries a non-PENDING transition', () => {
    // A pre-swap redrive resets ALERT→PENDING then crashes mid re-run: the row
    // sits PENDING with a stale ALERT transition, invisible to every scan.
    const s = mem();
    const row: DepositRow = {
      userId: 'u_reset',
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 1_000_000n,
      txSignature: 'RESET1',
      slot: 1,
      blockTimeMs: 1,
      tradeLeg: 'PENDING_SOL_CONFIRM',
      rexLeg: 'REX_SETTLED',
      history: [
        { leg: 'trade', state: 'ALERT', atMs: 1, txHash: null }, // stale reset artifact
        { leg: 'trade', state: 'PENDING_SOL_CONFIRM', atMs: 2, txHash: null },
        { leg: 'rex', state: 'REX_SETTLED', atMs: 1, txHash: null },
      ],
      retries: 0,
      rexRetries: 0,
    };
    s.ensureUser(row.userId, 1);
    s.insertDeposit(row);
    const res = s.recoverStuckDeposits();
    expect(res.trade).toContain('RESET1');
    const leg = s.db.prepare('SELECT trade_leg FROM deposits WHERE tx_signature = ?').get('RESET1') as {
      trade_leg: string;
    };
    expect(leg.trade_leg).toBe('ALERT'); // re-parked for the pre-swap/parked scans
  });

  it('recoverStuckDeposits does NOT re-park a healthy never-started leg (zero trade transitions)', () => {
    const s = mem();
    const row: DepositRow = {
      userId: 'u_fresh',
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 1_000_000n,
      txSignature: 'FRESH1',
      slot: 1,
      blockTimeMs: 1,
      tradeLeg: 'PENDING_SOL_CONFIRM',
      rexLeg: 'REX_SETTLED',
      history: [{ leg: 'rex', state: 'REX_SETTLED', atMs: 1, txHash: null }], // no trade transitions
      retries: 0,
      rexRetries: 0,
    };
    s.ensureUser(row.userId, 1);
    s.insertDeposit(row);
    const res = s.recoverStuckDeposits();
    expect(res.trade).not.toContain('FRESH1');
    const leg = s.db.prepare('SELECT trade_leg FROM deposits WHERE tx_signature = ?').get('FRESH1') as {
      trade_leg: string;
    };
    expect(leg.trade_leg).toBe('PENDING_SOL_CONFIRM'); // left for the unstarted scan
  });
});

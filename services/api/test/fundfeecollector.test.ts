// §3.5 — platform-fee collector: the 30% platform cut is computed exactly
// (excluding the referrer share) and swept to FEE_COLLECTOR immediately,
// idempotently. Pins: platformUnits = unitsFee − unitsReferrer; the sweep never
// double-sends.
import { describe, expect, it } from 'vitest';
import { FundLedger } from '../src/fund/shares.js';
import { crystallizeEpoch } from '../src/fund/fees.js';
import { REX_BASE, FEE_COLLECTOR } from '../src/fund/types.js';
import { sweepPlatformRex, debitTreasuryForSweep, reconcileFeeDebits, reconcilePendingSweeps, reconcileResidualBuys, reconcileTreasuryFromCustody } from '../src/fund/feeCollector.js';
import { FundStore } from '../src/fund/store.js';

const TOKENS = (n: number) => BigInt(n) * REX_BASE;
const noReferrer = () => null;
const notCharged = () => false;

describe('platformUnits — exact platform cut', () => {
  it('with NO referrer, the whole REX fee is the platform cut (== treasury increase)', () => {
    const l = new FundLedger();
    l.creditRexUnits('alice', TOKENS(1_000_000), 0.0001);
    const before = l.treasuryUnits;
    const r = crystallizeEpoch(l, 'e1', 0, 0.0002, noReferrer, notCharged); // price doubled
    expect(r.platformUnits > 0n).toBe(true);
    expect(r.platformUnits).toBe(l.treasuryUnits - before); // no referrer ⇒ all fee is platform
  });

  it('with a referrer, the platform cut EXCLUDES the 5/30 referrer share', () => {
    const l = new FundLedger();
    l.creditRexUnits('bob', TOKENS(1_000_000), 0.0001);
    const referrerOf = (u: string) => (u === 'bob' ? 'carol' : null);
    const r = crystallizeEpoch(l, 'e2', 0, 0.0002, referrerOf, notCharged);
    const totalFee = l.treasuryUnits; // started 0 → all fee units accrued here
    // platform = 25/30 of the fee (referrer gets 5/30), within 1 unit of rounding
    const expectedPlatform = (totalFee * 25n) / 30n;
    expect(r.platformUnits).toBeGreaterThan(0n);
    expect(r.platformUnits < totalFee).toBe(true);
    const diff = r.platformUnits > expectedPlatform ? r.platformUnits - expectedPlatform : expectedPlatform - r.platformUnits;
    expect(diff <= 1n).toBe(true);
  });

  it('a flat/negative price crystallizes NO platform fee', () => {
    const l = new FundLedger();
    l.creditRexUnits('dan', TOKENS(1_000_000), 0.0002);
    const r = crystallizeEpoch(l, 'e3', 0, 0.0001, noReferrer, notCharged); // price fell
    expect(r.platformUnits).toBe(0n);
  });
});

function mkStore() {
  const kv = new Map<string, string>();
  return { kv, getKv: (k: string): string | null => kv.get(k) ?? null, setKv: (k: string, v: string) => void kv.set(k, v) };
}
const conn = {} as never;

describe('sweepPlatformRex — idempotent, never double-sends', () => {
  it('sweeps nothing for a non-positive amount', async () => {
    const store = mkStore();
    const sig = await sweepPlatformRex({ conn, sendConn: conn, store, rexVault: {} as never }, 0n, 'e1');
    expect(sig).toBe(null);
    expect(store.kv.size).toBe(0);
  });

  it('returns the recorded signature from a completed marker (no re-send)', async () => {
    const store = mkStore();
    store.kv.set('fee_swept:e2', '100:5xRealSig');
    const sig = await sweepPlatformRex({ conn, sendConn: conn, store, rexVault: {} as never }, 100n, 'e2');
    expect(sig).toBe('5xRealSig');
  });

  it('returns null (does NOT re-send) while a pending marker is in flight', async () => {
    const store = mkStore();
    store.kv.set('fee_swept:e3', 'pending:100');
    const sig = await sweepPlatformRex({ conn, sendConn: conn, store, rexVault: {} as never }, 100n, 'e3');
    expect(sig).toBe(null);
  });

  it('collector defaults to the mandated wallet', () => {
    expect(FEE_COLLECTOR).toBe('4ZduREH5hsowxBEDhQdUkDxgAJxPWadeK2mVA3gam9Wf');
  });
});

describe('treasury debit — exactly-once, crash-reconciled', () => {
  it('debitTreasuryForSweep debits once and is idempotent', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    expect(debitTreasuryForSweep(store, l, TOKENS(30), 'e1')).toBe(true);
    expect(l.treasuryUnits).toBe(TOKENS(70));
    // second call for the same epoch is a no-op (no double debit)
    expect(debitTreasuryForSweep(store, l, TOKENS(30), 'e1')).toBe(false);
    expect(l.treasuryUnits).toBe(TOKENS(70));
  });

  it('reconcileFeeDebits applies a debit whose send completed but crashed pre-debit', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    // simulate: REX was sent (fee_swept done) but the debit never ran (no fee_debited)
    store.setKv('fee_swept:e2', `${TOKENS(30)}:5xSig`);
    const n = reconcileFeeDebits(store, l);
    expect(n).toBe(1);
    expect(l.treasuryUnits).toBe(TOKENS(70));
    // idempotent: a second reconcile does nothing
    expect(reconcileFeeDebits(store, l)).toBe(0);
    expect(l.treasuryUnits).toBe(TOKENS(70));
  });

  it('reconcileFeeDebits SKIPS a pending (unconfirmed) sweep — nothing was sent', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    store.setKv('fee_swept:e3', 'pending:30000000000');
    expect(reconcileFeeDebits(store, l)).toBe(0);
    expect(l.treasuryUnits).toBe(TOKENS(100)); // untouched
  });
});

// M6.35 — stuck `pending:` sweep markers are resolved by CUSTODY (ledger vs
// on-chain vault), never guessed: landed ⇒ complete + debit; never-sent ⇒
// marker deleted so the units become sweepable again; ambiguous ⇒ alert only.
describe('reconcilePendingSweeps', () => {
  const mk = () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(4000);
    return { store, l };
  };

  it('send LANDED (custody short by exactly the pending units) → completes marker + debits', () => {
    const { store, l } = mk();
    store.setKv('fee_swept:e9', `pending:${TOKENS(1000)}`);
    const ledgerTotal = TOKENS(4000); // only treasury
    const onChain = TOKENS(3000); // vault is short the 1000 that left
    const n = reconcilePendingSweeps(store, l, ledgerTotal, onChain);
    expect(n).toBe(1);
    expect(store.getKv('fee_swept:e9')).toBe(`${TOKENS(1000)}:RECOVERED`);
    expect(store.getKv('fee_debited:e9')).toBe('1');
    expect(l.treasuryUnits).toBe(TOKENS(3000)); // debited — accounting matches chain again
  });

  it('send NEVER left (custody intact) → deletes the marker so the units re-sweep', () => {
    const { store, l } = mk();
    store.setKv('fee_swept:e10', `pending:${TOKENS(1000)}`);
    const n = reconcilePendingSweeps(store, l, TOKENS(4000), TOKENS(4000));
    expect(n).toBe(1);
    expect(store.getKv('fee_swept:e10')).toBeNull();
    expect(l.treasuryUnits).toBe(TOKENS(4000)); // untouched — still sweepable
  });

  it('ambiguous drift → touches nothing, raises the ops alert', () => {
    const { store, l } = mk();
    store.setKv('fee_swept:e11', `pending:${TOKENS(1000)}`);
    const n = reconcilePendingSweeps(store, l, TOKENS(4000), TOKENS(3500)); // neither 0 nor 1000 missing
    expect(n).toBe(0);
    expect(store.getKv('fee_swept:e11')).toBe(`pending:${TOKENS(1000)}`);
    expect(store.getKv('fee_sweep_alert')).toContain('ops review');
  });
});

// F1 — a residual referrer buy landed on-chain but crashed before commitPayout:
// the bought REX sits UNCREDITED in the vault. reconcileResidualBuys credits the
// custody surplus into treasury (referrer money) and clears the intent marker so
// next epoch cannot buy it a second time.
describe('reconcileResidualBuys', () => {
  it('credits the on-chain surplus into treasury and clears the pending-buy marker', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    store.setKv('ref_buy_pending:e5', '1234'); // dangling intent (residualUsd), v != ''
    const ledgerTotal = TOKENS(1000); // whatever the ledger sums to
    const onChain = ledgerTotal + TOKENS(50); // vault holds 50 more (the orphaned buy)
    const n = reconcileResidualBuys(store, l, ledgerTotal, onChain);
    expect(n).toBe(1);
    expect(l.treasuryUnits).toBe(TOKENS(150)); // surplus folded into treasury
    // and RESERVED — the next sweep/withdraw must exclude it (referrer money),
    // else it leaks to the collector and is re-bought next epoch.
    expect(store.parkedReferralAUnits()).toBe(TOKENS(50));
    expect(store.getKv('ref_buy_pending:e5')).toBeNull();
  });

  it('accumulates the reserve on top of an existing parked-A balance', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    store.setKv('ref_parked_a_units', TOKENS(10).toString()); // a prior under-fill parked 10
    store.setKv('ref_buy_pending:e5b', '1234');
    reconcileResidualBuys(store, l, TOKENS(1000), TOKENS(1000) + TOKENS(50));
    expect(store.parkedReferralAUnits()).toBe(TOKENS(60)); // 10 prior + 50 recovered
  });

  it('a CLEARED marker (v == "") is ignored — nothing dangling, no credit', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    store.setKv('ref_buy_pending:e6', ''); // already committed
    const n = reconcileResidualBuys(store, l, TOKENS(1000), TOKENS(1050));
    expect(n).toBe(0);
    expect(l.treasuryUnits).toBe(TOKENS(100)); // untouched
  });

  it('a coexisting pending sweep makes attribution ambiguous → alert, touch nothing', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(100);
    store.setKv('ref_buy_pending:e7', '1234');
    store.setKv('fee_swept:e7', `pending:${TOKENS(50)}`);
    const n = reconcileResidualBuys(store, l, TOKENS(1000), TOKENS(1050));
    expect(n).toBe(0);
    expect(l.treasuryUnits).toBe(TOKENS(100)); // untouched
    expect(store.getKv('ref_buy_alert')).toContain('ops review');
    expect(store.getKv('ref_buy_pending:e7')).toBe('1234'); // still dangling for ops
  });
});

// F5 — safety net for an outstanding fee_debit_underrun marker: recompute the
// custody-authoritative treasury (on-chain vault − user holdings) and clamp
// ledger treasury DOWN to it if it over-counts. NEVER clamps up (never invents
// REX the vault does not hold).
describe('reconcileTreasuryFromCustody', () => {
  it('clamps ledger treasury DOWN to on-chain custody and clears the marker', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(500); // ledger THINKS it has 500
    store.setKv('fee_debit_underrun:e8', 'clamped');
    const userUnits = TOKENS(1000);
    const onChain = TOKENS(1200); // custody says treasury is only 200
    const n = reconcileTreasuryFromCustody(store, l, userUnits, onChain);
    expect(n).toBe(1);
    expect(l.treasuryUnits).toBe(TOKENS(200)); // clamped down to custody
    expect(store.getKv('treasury_drift_corrected')).toContain('clamped to');
    expect(store.getKv('fee_debit_underrun:e8')).toBeNull();
  });

  it('NEVER clamps up — ledger under custody is left alone (conservative)', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(50); // ledger under-counts vs custody
    store.setKv('fee_debit_underrun:e9', 'clamped');
    const n = reconcileTreasuryFromCustody(store, l, TOKENS(1000), TOKENS(1200)); // custody treasury = 200
    expect(n).toBe(1);
    expect(l.treasuryUnits).toBe(TOKENS(50)); // untouched — never invents REX
    expect(store.getKv('treasury_drift_corrected')).toBeNull();
    expect(store.getKv('fee_debit_underrun:e9')).toBeNull(); // marker still cleared
  });

  it('no marker → no-op', () => {
    const store = new FundStore(':memory:');
    const l = new FundLedger();
    l.treasuryUnits = TOKENS(500);
    expect(reconcileTreasuryFromCustody(store, l, TOKENS(1000), TOKENS(1000))).toBe(0);
    expect(l.treasuryUnits).toBe(TOKENS(500));
  });
});

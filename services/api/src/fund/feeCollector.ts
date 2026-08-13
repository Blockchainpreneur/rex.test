// §3.5 — sweep the PLATFORM performance-fee cut to the external collector wallet
// (FEE_COLLECTOR), on-chain and immediately at crystallization. REX-appreciation
// fees are swept in REX (native token-2022 transfer from the rex-vault); HL
// trading-profit fees are swept in SOL at withdraw settlement. Referrer cuts are
// NEVER swept here — they remain in treasury for the referral payout flow.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { deliverRex } from './rexDeliver.js';
import { confirmSig } from './confirm.js';
import { FEE_COLLECTOR, REX_MINT_MAINNET } from './types.js';
import type { FundStore } from './store.js';
import type { FundLedger } from './shares.js';

export interface CollectorDeps {
  conn: Connection;
  sendConn: Connection;
  store: Pick<FundStore, 'getKv' | 'setKv'>;
  collector?: string;
}

/** Transfer `units` REX from the rex-vault → FEE_COLLECTOR immediately.
 *  Idempotent per `idemKey`: a `pending` marker is written BEFORE the send so a
 *  crash-resume never double-sweeps (it returns null and parks for ops). Returns
 *  the signature, null if nothing to sweep / already-in-flight. */
export async function sweepPlatformRex(
  deps: CollectorDeps & { rexVault: Keypair },
  units: bigint,
  idemKey: string,
): Promise<string | null> {
  if (units <= 0n) return null;
  const KEY = `fee_swept:${idemKey}`;
  const seen = deps.store.getKv(KEY);
  if (seen) return seen.startsWith('pending') ? null : (seen.split(':')[1] ?? null);
  const collector = deps.collector ?? FEE_COLLECTOR;
  deps.store.setKv(KEY, `pending:${units}`);
  const sig = await deliverRex(
    deps.conn,
    deps.rexVault,
    collector,
    units,
    new PublicKey(REX_MINT_MAINNET),
    deps.sendConn,
  );
  deps.store.setKv(KEY, `${units}:${sig}`);
  return sig;
}

/** Exactly-once treasury debit for a completed sweep. Debits treasury by
 *  `platformUnits` and marks `fee_debited:<epochId>` — no-op if already marked.
 *  Returns true iff it debited this call. Keep the debit and the marker together
 *  so a crash cannot both send REX and skip the debit (that is reconciled at
 *  boot by reconcileFeeDebits). */
export function debitTreasuryForSweep(
  store: Pick<FundStore, 'getKv' | 'setKv' | 'saveLedger'>,
  ledger: FundLedger,
  platformUnits: bigint,
  epochId: string,
): boolean {
  if (store.getKv(`fee_debited:${epochId}`) === '1') return false;
  if (ledger.treasuryUnits < platformUnits) {
    // Clamping silently absorbs an accounting inconsistency — surface it.
    store.setKv(`fee_debit_underrun:${epochId}`, `${platformUnits} > treasury ${ledger.treasuryUnits}`);
  }
  ledger.treasuryUnits = ledger.treasuryUnits > platformUnits ? ledger.treasuryUnits - platformUnits : 0n;
  store.setKv(`fee_debited:${epochId}`, '1');
  store.saveLedger(ledger);
  return true;
}

/** Boot reconciliation: a crash between the on-chain REX send (fee_swept marker
 *  = `<units>:<sig>`) and the treasury debit would leave treasury over-counting.
 *  At start, for every COMPLETED sweep lacking a fee_debited marker, apply the
 *  debit. Idempotent — safe to run every boot. Returns the number reconciled. */
export function reconcileFeeDebits(store: FundStore, ledger: FundLedger): number {
  const rows = store.db
    .prepare("SELECT k, v FROM fund_kv WHERE k LIKE 'fee_swept:%'")
    .all() as Array<{ k: string; v: string }>;
  let n = 0;
  for (const { k, v } of rows) {
    if (v.startsWith('pending')) continue; // send never confirmed → nothing sent, nothing to debit
    const epochId = k.slice('fee_swept:'.length);
    const units = BigInt(v.split(':')[0] || '0');
    if (units > 0n && debitTreasuryForSweep(store, ledger, units, epochId)) n++;
  }
  return n;
}

/** Boot reconciliation for STUCK `pending:` sweep markers (a send that threw
 *  or a confirm that timed out leaves `pending` forever: the epoch is never
 *  re-swept and, if the tx actually LANDED, treasury over-counts vs on-chain).
 *  Decide via custody: `missing = ledgerTotalUnits − onChainVaultUnits`.
 *  - missing == Σ pendingUnits → every pending send LANDED: complete each
 *    marker and apply its debit (custody restored).
 *  - missing == 0 → nothing left the vault: DELETE the markers so the units
 *    (still in treasury) become sweepable again.
 *  - anything else → ambiguous drift: alert, touch nothing.
 *  Returns how many markers were resolved. */
export function reconcilePendingSweeps(
  store: FundStore,
  ledger: FundLedger,
  ledgerTotalUnits: bigint,
  onChainVaultUnits: bigint,
): number {
  // REX markers only — SOL sweep (`fee_swept_sol:`) is not wired (sweepPlatformSol
  // has no live caller) and SOL is not in the REX custody-conservation model, so
  // it must NOT be reconciled here. Wiring the HL-profit SOL sweep requires its
  // own reconcile path first (see sweepPlatformSol header).
  const pendingRex = store.db
    .prepare("SELECT k, v FROM fund_kv WHERE k LIKE 'fee_swept:%' AND v LIKE 'pending%'")
    .all() as Array<{ k: string; v: string }>;
  if (pendingRex.length === 0) return 0;
  const pendingSum = pendingRex.reduce((s, r) => s + BigInt(r.v.split(':')[1] ?? '0'), 0n);
  const missing = ledgerTotalUnits - onChainVaultUnits;
  let resolved = 0;
  if (missing === pendingSum && pendingSum > 0n) {
    for (const r of pendingRex) {
      const units = BigInt(r.v.split(':')[1] ?? '0');
      const epochId = r.k.slice('fee_swept:'.length);
      store.setKv(r.k, `${units}:RECOVERED`);
      debitTreasuryForSweep(store, ledger, units, epochId);
      resolved++;
    }
  } else if (missing === 0n) {
    for (const r of pendingRex) {
      store.db.prepare('DELETE FROM fund_kv WHERE k = ?').run(r.k);
      resolved++;
    }
  } else {
    store.setKv(
      'fee_sweep_alert',
      `pending markers ${pendingRex.length} (${pendingSum} units) but custody missing ${missing} — ops review`,
    );
  }
  return resolved;
}

/** Boot reconciliation for a residual referrer buy that landed on-chain but
 *  crashed before `commitPayout`: the bought REX sits in the vault UNCREDITED
 *  (ledger under-counts vs on-chain), and next epoch would buy it AGAIN — the
 *  first batch orphaned in the collector after the next sweep. A dangling
 *  `ref_buy_pending:<epoch>` marker flags that window. Credit any custody SURPLUS
 *  (onChain − ledgerTotal) into treasury (it is referrer money owed) and clear
 *  the markers. Run BEFORE reconcilePendingSweeps so the surplus doesn't mask a
 *  sweep's shortfall; if BOTH a buy AND a sweep dangle, the attribution is
 *  ambiguous — alert and touch nothing. Returns markers resolved. */
export function reconcileResidualBuys(
  store: FundStore,
  ledger: FundLedger,
  ledgerTotalUnits: bigint,
  onChainVaultUnits: bigint,
): number {
  const rows = store.db
    .prepare("SELECT k FROM fund_kv WHERE k LIKE 'ref_buy_pending:%' AND v != ''")
    .all() as Array<{ k: string }>;
  if (rows.length === 0) return 0;
  const pendingSweep = store.db
    .prepare("SELECT 1 FROM fund_kv WHERE k LIKE 'fee_swept:%' AND v LIKE 'pending%' LIMIT 1")
    .get();
  if (pendingSweep) {
    store.setKv('ref_buy_alert', 'residual-buy pending coincides with a pending sweep — ops review');
    return 0;
  }
  const surplus = onChainVaultUnits - ledgerTotalUnits;
  const tx = store.db.transaction(() => {
    if (surplus > 0n) {
      ledger.treasuryUnits += surplus; // orphaned bought REX → treasury (referrer money)
      store.saveLedger(ledger);
      // RESERVE it. This surplus is stream-A referrer REX bought for a specific
      // referrer whose payout crashed pre-commit; the next epoch's A-waterfall
      // distributes it. Until then the platform sweep AND the withdraw waterfall
      // must EXCLUDE it (both subtract parkedReferralAUnits()) — otherwise the
      // very next sweep in THIS same tick sends it to the collector and next
      // epoch re-buys it (referrer money paid twice, platform over-collects). The
      // in-process under-fill path parks the identical money into this same kv
      // (epochJob.ts); the crash-recovery path must mirror it, not forget it.
      const parked = BigInt(store.getKv('ref_parked_a_units') ?? '0') + surplus;
      store.setKv('ref_parked_a_units', parked.toString());
    }
    for (const r of rows) store.db.prepare('DELETE FROM fund_kv WHERE k = ?').run(r.k);
  });
  tx();
  return rows.length;
}

/** Boot safety-net for an outstanding `fee_debit_underrun:` marker (a sweep
 *  debit that clamped because ledger treasury was short of what was swept — the
 *  M6.37 reserve now prevents the primary cause, but this closes any residual
 *  drift). Recompute the custody-authoritative treasury (on-chain vault − Σ user
 *  unit holdings) and, if ledger treasury is OVER that, clamp it DOWN — never up
 *  (never invent REX the vault does not hold; the fund must never over-spend).
 *  Under-counting is left alone (conservative — a real sweep debit or in-flight
 *  op). Surfaces the drift and clears the resolved markers. Returns 1 if it ran. */
export function reconcileTreasuryFromCustody(
  store: FundStore,
  ledger: FundLedger,
  ledgerUserUnits: bigint,
  onChainVaultUnits: bigint,
): number {
  const markers = store.db
    .prepare("SELECT k FROM fund_kv WHERE k LIKE 'fee_debit_underrun:%'")
    .all() as Array<{ k: string }>;
  if (markers.length === 0) return 0;
  const expected = onChainVaultUnits - ledgerUserUnits;
  const custodyTreasury = expected > 0n ? expected : 0n;
  const tx = store.db.transaction(() => {
    if (ledger.treasuryUnits > custodyTreasury) {
      const drift = ledger.treasuryUnits - custodyTreasury;
      ledger.treasuryUnits = custodyTreasury; // clamp DOWN to on-chain custody
      store.saveLedger(ledger);
      store.setKv('treasury_drift_corrected', `-${drift} (ledger over custody, clamped to ${custodyTreasury})`);
    }
    for (const m of markers) store.db.prepare('DELETE FROM fund_kv WHERE k = ?').run(m.k);
  });
  tx();
  return 1;
}

/** Transfer `lamports` SOL from `from` → FEE_COLLECTOR immediately (the HL
 *  trading-profit platform cut, settled in SOL on Solana). Idempotent per key.
 *  NOTE: NOT wired to any live caller — do not enable without first adding a SOL
 *  reconcile path (reconcilePendingSweeps handles REX custody only). */
export async function sweepPlatformSol(
  deps: CollectorDeps & { from: Keypair },
  lamports: bigint,
  idemKey: string,
): Promise<string | null> {
  if (lamports <= 0n) return null;
  const KEY = `fee_swept_sol:${idemKey}`;
  const seen = deps.store.getKv(KEY);
  if (seen) return seen.startsWith('pending') ? null : (seen.split(':')[1] ?? null);
  const collector = deps.collector ?? FEE_COLLECTOR;
  deps.store.setKv(KEY, `pending:${lamports}`);
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: deps.from.publicKey,
      toPubkey: new PublicKey(collector),
      lamports: Number(lamports),
    }),
  );
  const bh = await deps.sendConn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = deps.from.publicKey;
  tx.sign(deps.from);
  const sig = await deps.sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  await confirmSig(deps.sendConn, sig, bh.lastValidBlockHeight, 'feeSweepSol');
  deps.store.setKv(KEY, `${lamports}:${sig}`);
  return sig;
}

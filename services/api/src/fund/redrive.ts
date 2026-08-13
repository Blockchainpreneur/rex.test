// §2.2 recovery — AUTONOMOUS redrive of trade legs parked at the burn.
//
// The one real-money park shape (2026-08-11): swap DONE (USDC sitting in the
// sol_ops ATA), burn never fired (arb_ops had no gas), leg in ALERT. Nothing
// is lost — the USDC is idle. This module finds exactly that shape, re-arms
// gas (USDC→ETH via the confirmed DLN path in the gasFromUsdc seam), resets
// the FSM under hard guards (NEVER past a fired burn), and resumes the leg at
// the burn with the swap's EXACT on-chain USDC amount (read from the swap tx's
// token-balance delta — trustless, no recomputation).
import type { Connection } from '@solana/web3.js';
import type { DepositRow, DepositTracker } from './deposits.js';
import type { FundStore } from './store.js';

export interface RedriveCandidate {
  txSignature: string;
  userId: string;
  swapSig: string;
}

/** Deposits whose trade leg is ALERT with a completed swap and NO burn. */
export function findParkedBurnLegs(store: FundStore): RedriveCandidate[] {
  const rows = store.db
    .prepare(
      `SELECT d.tx_signature AS sig, d.user_id AS uid,
              (SELECT t.tx_hash FROM deposit_transitions t
                WHERE t.tx_signature = d.tx_signature AND t.leg='trade'
                  AND t.state='SWAPPING_USDC' AND t.tx_hash IS NOT NULL
                ORDER BY t.id LIMIT 1) AS swap_sig
         FROM deposits d
        WHERE d.trade_leg = 'ALERT'
          AND NOT EXISTS (SELECT 1 FROM deposit_transitions b
                           WHERE b.tx_signature = d.tx_signature
                             AND b.leg='trade' AND b.state='BRIDGING_CCTP')`,
    )
    .all() as Array<{ sig: string; uid: string; swap_sig: string | null }>;
  return rows
    .filter((r): r is { sig: string; uid: string; swap_sig: string } => !!r.swap_sig)
    .map((r) => ({ txSignature: r.sig, userId: r.uid, swapSig: r.swap_sig }));
}

/** EXACT USDC received by `owner` in tx `sig` (post − pre token balances for
 *  the mint). Trustless source for "how much did the swap actually produce".
 *
 *  Returns `null` when the tx is NOT FOUND / unreadable — a state that is NOT
 *  proof of "never landed": the read conn is `finalized` while sends confirm at
 *  `confirmed`, so a just-landed tx (or one dropped from a keyless RPC's short
 *  history window) reads as absent for ~30-45s. A found tx — success OR on-chain
 *  failure — returns its real delta (0n for a failed/no-move tx). Callers MUST
 *  treat null as "unknown → block", and only 0n as "proven no USDC moved".
 *  2026-08-12: the old `return 0n` on not-found let a crash-restart inside the
 *  finalization window re-burn/re-swap with another leg's co-resident USDC. */
export async function usdcDeltaOfTx(
  conn: Connection,
  sig: string,
  owner: string,
  mint: string,
): Promise<bigint | null> {
  const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 });
  if (!tx?.meta) return null;
  const sum = (
    balances: Array<{ owner?: string; mint: string; uiTokenAmount: { amount: string } }> | null | undefined,
  ) =>
    (balances ?? [])
      .filter((b) => b.owner === owner && b.mint === mint)
      .reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
}

export interface RedriveDeps {
  store: FundStore;
  tracker: DepositTracker;
  nowMs(): number;
  /** Exact swap output for a candidate (usdcDeltaOfTx wired live). `null` =
   *  tx unreadable/not-found (unknown → skip, never resume on a guess). */
  swappedUsdc(c: RedriveCandidate): Promise<bigint | null>;
  /** Current sol_ops USDC ATA balance (floor — never resume more than held). */
  usdcAtaBalance(): Promise<bigint>;
  /** For a burn_sent intent sig: the USDC the tx actually BURNED from the ops
   *  ATA (positive), 0n if the tx is FOUND but failed/never-burned, `null` if
   *  the tx is unreadable/not-found (unknown → skip, never re-burn on a guess). */
  burnedUsdcOfTx(sig: string): Promise<bigint | null>;
  /** runTradeLeg(tradeDeps, row, 0n, {swappedUsdcUnits, burnTxSig?}) wired live. */
  runLeg(row: DepositRow, swappedUsdcUnits: bigint, burnTxSig?: string): Promise<'ACTIVE' | 'ALERT' | 'BUFFERED'>;
  /** Atomically (synchronous check+set) claim the per-USER buffer slot; returns
   *  false if a leg for this user is already in flight. A trade leg mutates the
   *  per-USER sub-$5 buffer cell (a single in-memory value, absolute writes)
   *  OUTSIDE the ledger mutex, so two concurrent same-user legs corrupt it
   *  (strand / over-burn). The scan MUST acquire BEFORE its first await and hold
   *  across the whole candidate. When absent, no per-user gating (tests). */
  tryAcquireUser?(userId: string): boolean;
  /** Release the per-user slot claimed by tryAcquireUser. */
  releaseUser?(userId: string): void;
  maxAttempts?: number;
}

/** Scan + redrive every parked-at-burn leg, sequentially (they share the ops
 *  ATA). Idempotent via `trade_redrive:<sig>` (done | n:<attempts> | blocked).
 *  Returns how many legs finished ACTIVE/BUFFERED this pass. */
export async function redriveParkedTradeLegs(deps: RedriveDeps): Promise<number> {
  const max = deps.maxAttempts ?? 3;
  let recovered = 0;
  for (const c of findParkedBurnLegs(deps.store)) {
    const KEY = `trade_redrive:${c.txSignature}`;
    const seen = deps.store.getKv(KEY);
    // 'blocked:' is NOT sticky — it records a read-side miss (empty ATA, RPC
    // hiccup on the swap lookup) and the next scan re-checks. Only 'done' and
    // an exhausted attempt budget stop the scan: reads are free, effects are
    // guarded by the reset/idempotency machinery downstream.
    if (seen === 'done') continue;
    const attempts = seen?.startsWith('n:') ? Number(seen.slice(2)) : 0;
    if (attempts >= max) continue;
    const row = deps.tracker.get(c.txSignature);
    if (!row || row.tradeLeg !== 'ALERT') continue;
    // Acquire the per-user slot ATOMICALLY (a synchronous check+set) BEFORE any
    // await, and HOLD it across the whole candidate — the decision reads AND the
    // resumed leg all touch this user's single shared sub-$5 buffer cell. A busy
    // user (live poll leg or another redrive) is skipped with no attempt consumed
    // and retried next pass. Holding across the awaits closes the TOCTOU a
    // check-then-await-then-run would leave open (2026-08-13 Round-4).
    if (deps.tryAcquireUser && !deps.tryAcquireUser(row.userId)) continue;
    try {
      // Shape 2 — the burn was BROADCAST (intent marker) and may have landed
      // even though the FSM never recorded it (confirm died on a landed tx,
      // live 2026-08-11). Verify on-chain: if the tx burned USDC, the funds are
      // COMMITTED to CCTP — never re-burn; resume at the attestation instead.
      const burnSent = deps.store.getKv(`burn_sent:${c.txSignature}`);
      if (burnSent) {
        const burned = await deps
          .burnedUsdcOfTx(burnSent)
          .catch(() => deps.burnedUsdcOfTx(burnSent))
          .catch(() => null);
        if (burned === null) {
          // Tx unreadable (finalization/indexing lag or a pruned history window).
          // NEVER treat this as "never burned" — that path re-burns with another
          // leg's USDC. Block non-stickily; the next scan re-reads once it lands.
          deps.store.setKv(KEY, 'blocked:burn_read_failed');
          continue;
        }
        if (burned > 0n) {
          deps.store.setKv(KEY, `n:${attempts + 1}`);
          deps.tracker.resetTradeToSwapped(c.txSignature, deps.nowMs());
          deps.store.updateDeposit(row, row.history.at(-1));
          const res2 = await deps.runLeg(row, burned, burnSent).catch(() => 'ALERT' as const);
          if (res2 === 'ACTIVE') {
            deps.store.setKv(KEY, 'done');
            recovered++;
          } else if (deps.tracker.get(c.txSignature)?.tradeLeg === 'SWAPPING_USDC') {
            deps.tracker.advance(c.txSignature, 'ALERT', deps.nowMs(), null);
            deps.store.updateDeposit(row, row.history.at(-1));
          }
          continue;
        }
        // burned === 0n — tx FOUND but failed/never-burned: the USDC is still
        // ours. Clear the intent (preserving the failed sig for forensics) and
        // fall through to the normal parked-at-burn flow.
        deps.store.setKv(`burn_sent:${c.txSignature}`, '');
        deps.store.setKv(`burn_sent_failed:${c.txSignature}`, burnSent);
      }

      // One in-place retry per read — a transient RPC miss must not skip a scan.
      const swapped = await deps.swappedUsdc(c).catch(() => deps.swappedUsdc(c)).catch(() => null);
      if (swapped === null || swapped <= 0n) {
        // null = unreadable (block, retry next scan); ≤0 = proven no swap output.
        deps.store.setKv(KEY, swapped === null ? 'blocked:swap_read_failed' : 'blocked:no_swap_delta');
        continue;
      }
      const held = await deps.usdcAtaBalance().catch(() => deps.usdcAtaBalance()).catch(() => 0n);
      // The leg's gas step subtracts its recorded spend from the units we pass.
      // If a PRIOR attempt already spent gas, the live ATA is ALREADY net of it —
      // add the recorded spend back so the leg's subtraction reproduces the live
      // number instead of double-charging it (real-money bug 2026-08-11: 5.70
      // held − 2.05 re-subtracted = 3.65 "buffered", stranding 2.05 unaccounted).
      const gasSeen = deps.store.getKv(`gas_topup_usdc:${c.txSignature}`);
      const gasSpent =
        gasSeen && !gasSeen.startsWith('pending') && !gasSeen.startsWith('failed:')
          ? BigInt(gasSeen.split(':')[0] || '0')
          : 0n;
      const avail = held + gasSpent;
      const units = swapped < avail ? swapped : avail;
      if (held <= 0n) {
        deps.store.setKv(KEY, 'blocked:ata_empty');
        continue;
      }
      deps.store.setKv(KEY, `n:${attempts + 1}`);
      deps.tracker.resetTradeToSwapped(c.txSignature, deps.nowMs());
      deps.store.updateDeposit(row, row.history.at(-1));
      const res = await deps.runLeg(row, units).catch(() => 'ALERT' as const);
      if (res === 'ACTIVE' || res === 'BUFFERED') {
        deps.store.setKv(KEY, 'done');
        recovered++;
      } else if (deps.tracker.get(c.txSignature)?.tradeLeg === 'SWAPPING_USDC') {
        // The run failed BEFORE the FSM could park (thrown outside a step): put
        // the leg back in ALERT so the next scan still sees the candidate.
        deps.tracker.advance(c.txSignature, 'ALERT', deps.nowMs(), null);
        deps.store.updateDeposit(row, row.history.at(-1));
      }
    } finally {
      deps.releaseUser?.(row.userId);
    }
  }
  return recovered;
}

// ---------------------------------------------------- never-started trade legs

export interface UnstartedCandidate {
  txSignature: string;
  userId: string;
  /** The captured trade-half, from the durable `trade_lamports:` marker. */
  tradeLamports: bigint;
}

/** Deposits whose REX leg settled (capture provably succeeded) but whose trade
 *  leg NEVER advanced past PENDING_SOL_CONFIRM — a crash in the window between
 *  the rex leg settling and runTradeLeg's first FSM write (real money
 *  2026-08-11: 3.079 SOL deposit 5TEZ…). The watcher dedups the sig and the
 *  parked-at-burn scan only sees ALERT legs, so nothing else ever re-drives
 *  these. `trade_lamports > 0` excludes rex-only-era rows (split was 100% REX,
 *  nothing to trade) and dust parks. */
export function findUnstartedTradeLegs(store: FundStore): UnstartedCandidate[] {
  const rows = store.db
    .prepare(
      `SELECT d.tx_signature AS sig, d.user_id AS uid, f.v AS lam
         FROM deposits d
         JOIN fund_kv f ON f.k = 'trade_lamports:' || d.tx_signature
        WHERE d.trade_leg = 'PENDING_SOL_CONFIRM'
          AND d.rex_leg = 'REX_SETTLED'
          AND CAST(f.v AS INTEGER) > 0
          AND NOT EXISTS (SELECT 1 FROM deposit_transitions t
                           WHERE t.tx_signature = d.tx_signature
                             AND t.leg = 'trade'
                             AND t.state != 'PENDING_SOL_CONFIRM')`,
    )
    .all() as Array<{ sig: string; uid: string; lam: string }>;
  return rows.map((r) => ({ txSignature: r.sig, userId: r.uid, tradeLamports: BigInt(r.lam) }));
}

/** Kept in the wallet so the leg's own sends (swap/burn fees, ATA rent) never
 *  bounce; the recorded principal is floored to balance − this. */
const START_FEE_HEADROOM_LAMPORTS = 5_000_000n; // 0.005 SOL
/** Below this there is nothing meaningful to bridge — block (non-sticky). */
const MIN_START_LAMPORTS = 1_000_000n;

export interface UnstartedRedriveDeps {
  store: FundStore;
  tracker: DepositTracker;
  nowMs(): number;
  /** Live sol_ops SOL balance — the leg's principal must still be there. */
  solOpsLamports(): Promise<bigint>;
  /** usdcDeltaOfTx for a `swap_sent` sig — did a broadcast-but-unadvanced swap
   *  actually land? null = unreadable (block), >0 = landed, 0 = failed. Only
   *  consulted when a `swap_sent` marker exists for the candidate. */
  swappedUsdcBySig?(sig: string): Promise<bigint | null>;
  /** True while a LIVE trade leg holds this sig (runs outside the ledger mutex);
   *  the scan must not mutate a row a live leg is driving. */
  isLegRunning?(sig: string): boolean;
  /** Atomically claim / release the per-USER buffer slot (see RedriveDeps). Held
   *  across the whole candidate to serialize the shared sub-$5 buffer cell. */
  tryAcquireUser?(userId: string): boolean;
  releaseUser?(userId: string): void;
  /** runTradeLeg(tradeDeps(lamports), row, lamports) wired live. */
  runLegFromStart(row: DepositRow, lamports: bigint): Promise<'ACTIVE' | 'ALERT' | 'BUFFERED'>;
  maxAttempts?: number;
}

/** Launch every never-started trade leg from the top of its FSM. The leg runs
 *  the FULL path (swap → gas → burn → …), so a mid-run failure parks in a
 *  shape the OTHER recovery machinery already covers (parked-at-burn scan,
 *  recoverStuckDeposits). Idempotent via `trade_start:<sig>`
 *  (done | n:<attempts> | blocked — blocked is non-sticky). */
export async function redriveUnstartedTradeLegs(deps: UnstartedRedriveDeps): Promise<number> {
  const max = deps.maxAttempts ?? 3;
  let recovered = 0;
  for (const c of findUnstartedTradeLegs(deps.store)) {
    const KEY = `trade_start:${c.txSignature}`;
    const seen = deps.store.getKv(KEY);
    if (seen === 'done') continue;
    const attempts = seen?.startsWith('n:') ? Number(seen.slice(2)) : 0;
    if (attempts >= max) continue;
    const row = deps.tracker.get(c.txSignature);
    if (!row || row.tradeLeg !== 'PENDING_SOL_CONFIRM') continue;
    // A LIVE leg drives this exact shape (PENDING, no transitions) in the window
    // between its rex leg settling and its first swap advance — it runs outside
    // the ledger mutex. Never mutate a row a live leg holds (2026-08-13 race).
    if (deps.isLegRunning?.(c.txSignature)) continue;
    // Hold the per-user buffer slot across the whole candidate (see the parked
    // scan). Acquired atomically BEFORE the on-chain reads below — a check-then-
    // await-then-run would leave a poll leg a TOCTOU window (2026-08-13 Round-4).
    if (deps.tryAcquireUser && !deps.tryAcquireUser(row.userId)) continue;
    try {
      // A swap that BROADCAST but crashed before the SWAPPING_USDC advance leaves
      // this same shape WITH a `swap_sent` marker. Verify it on-chain before any
      // from-start re-swap: landed → fold into the parked-at-burn shape (the burn
      // scan resumes with the exact delta); unreadable → block; failed → re-run.
      const swapSent = deps.swappedUsdcBySig ? deps.store.getKv(`swap_sent:${c.txSignature}`) : null;
      if (swapSent && deps.swappedUsdcBySig) {
        const read = deps.swappedUsdcBySig;
        const delta = await read(swapSent)
          .catch(() => read(swapSent))
          .catch(() => null);
        if (delta === null) {
          deps.store.setKv(KEY, 'blocked:swap_read_failed'); // non-sticky — retry next scan
          continue;
        }
        if (delta > 0n) {
          // recordProvenSwapFromPending appends TWO transitions (SWAPPING_USDC with
          // the swap sig, then ALERT). updateDeposit persists ONE at a time, so both
          // must be written — the parked-at-burn scan keys off the SWAPPING_USDC row
          // (findParkedBurnLegs); persisting only the last ALERT would strand it.
          const before = row.history.length;
          deps.tracker.recordProvenSwapFromPending(c.txSignature, deps.nowMs(), swapSent);
          for (const t of row.history.slice(before)) deps.store.updateDeposit(row, t);
          deps.store.setKv(KEY, 'done'); // ownership moves to the parked-at-burn scan
          recovered++;
          continue;
        }
        // delta === 0n — swap FOUND but failed on-chain: the SOL principal is
        // intact, fall through to a legitimate from-start re-run.
      }
      const held = await deps.solOpsLamports().catch(() => deps.solOpsLamports()).catch(() => 0n);
      // The wallet pays send fees from the same balance the principal sits in,
      // so the live balance can run a few million lamports UNDER the recorded
      // principal (live 2026-08-12: 1,536,376,802 vs 1,539,182,240). Floor the
      // run to what is actually spendable (balance − fee headroom) instead of
      // blocking forever; block only when even that is dust.
      const spendable = held - START_FEE_HEADROOM_LAMPORTS;
      if (spendable < MIN_START_LAMPORTS) {
        deps.store.setKv(KEY, 'blocked:insufficient_sol_ops');
        continue;
      }
      const lamports = c.tradeLamports < spendable ? c.tradeLamports : spendable;
      deps.store.setKv(KEY, `n:${attempts + 1}`);
      const res = await deps.runLegFromStart(row, lamports).catch(() => 'ALERT' as const);
      if (res === 'ACTIVE' || res === 'BUFFERED') {
        deps.store.setKv(KEY, 'done');
        recovered++;
      }
    } finally {
      deps.releaseUser?.(row.userId);
    }
  }
  return recovered;
}

// ------------------------------------------------------- pre-swap ALERT legs

export interface PreSwapCandidate {
  txSignature: string;
  userId: string;
  tradeLamports: bigint;
  /** The failed swap's signature, extracted from the `trade_alert:` reason —
   *  the only lead on whether that send actually landed. */
  failedSwapSig: string | null;
}

/** Deposits whose trade leg parked in ALERT BEFORE a swap ever recorded a
 *  transition hash (send threw / blockhash expired mid-restart, live
 *  2026-08-12: deposit 2Hxcyb…). Invisible to BOTH other scans: parked-at-burn
 *  requires a swap-with-hash transition; unstarted requires PENDING state. */
export function findPreSwapAlertLegs(store: FundStore): PreSwapCandidate[] {
  const rows = store.db
    .prepare(
      `SELECT d.tx_signature AS sig, d.user_id AS uid, f.v AS lam,
              (SELECT a.v FROM fund_kv a WHERE a.k = 'trade_alert:' || d.tx_signature) AS alertv,
              (SELECT b.v FROM fund_kv b WHERE b.k = 'burn_sent:' || d.tx_signature)  AS burnv
         FROM deposits d
         JOIN fund_kv f ON f.k = 'trade_lamports:' || d.tx_signature
        WHERE d.trade_leg = 'ALERT'
          AND CAST(f.v AS INTEGER) > 0
          AND NOT EXISTS (SELECT 1 FROM deposit_transitions t
                           WHERE t.tx_signature = d.tx_signature AND t.leg='trade'
                             AND t.state='SWAPPING_USDC' AND t.tx_hash IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM deposit_transitions t2
                           WHERE t2.tx_signature = d.tx_signature AND t2.leg='trade'
                             AND t2.state='BRIDGING_CCTP')`,
    )
    .all() as Array<{ sig: string; uid: string; lam: string; alertv: string | null; burnv: string | null }>;
  return rows
    .filter((r) => !r.burnv) // a burn intent means money may be past the swap — not ours
    .map((r) => ({
      txSignature: r.sig,
      userId: r.uid,
      tradeLamports: BigInt(r.lam),
      // Anchor on the `swap <SIG>` token the failing swap seam always writes
      // (`swapToUsdc: swap <sig> failed: …`) rather than "first 64-char base58
      // run" — the latter could in principle latch onto an unrelated base58 blob
      // in a future error body and prove-swap the WRONG tx (redrive #7). No match
      // ⇒ null ⇒ the from-start path (never a spurious recordProvenSwap).
      failedSwapSig: r.alertv?.match(/swap ([1-9A-HJ-NP-Za-km-z]{64,90})/)?.[1] ?? null,
    }));
}

export interface PreSwapRedriveDeps {
  store: FundStore;
  tracker: DepositTracker;
  nowMs(): number;
  /** usdcDeltaOfTx for an arbitrary sig — did the failed swap actually land?
   *  `null` = tx unreadable/not-found (unknown → block, never re-swap on a
   *  guess); 0n = FOUND but produced no USDC (proven never-landed for us). */
  swappedUsdcBySig(sig: string): Promise<bigint | null>;
  /** Live sol_ops SOL balance (the principal must still be spendable). */
  solOpsLamports(): Promise<bigint>;
  /** runTradeLeg from the top (same seam as redriveUnstartedTradeLegs). */
  runLegFromStart(row: DepositRow, lamports: bigint): Promise<'ACTIVE' | 'ALERT' | 'BUFFERED'>;
  /** Atomically claim / release the per-USER buffer slot (see RedriveDeps). Held
   *  across the whole candidate to serialize the shared sub-$5 buffer cell. */
  tryAcquireUser?(userId: string): boolean;
  releaseUser?(userId: string): void;
  maxAttempts?: number;
}

/** Redrive trade legs that parked BEFORE the swap. If the failed swap sig is
 *  PROVEN landed on-chain, repair the row into the parked-at-burn shape (the
 *  burn scan then resumes it with the exact USDC delta — run this scan FIRST
 *  in the pass). If proven never-landed, re-run the leg from the top with the
 *  recorded principal floored to the live balance. On an unverifiable read,
 *  block (non-sticky) — never guess with money. */
export async function redrivePreSwapTradeLegs(deps: PreSwapRedriveDeps): Promise<number> {
  const max = deps.maxAttempts ?? 3;
  let recovered = 0;
  for (const c of findPreSwapAlertLegs(deps.store)) {
    const KEY = `trade_preswap:${c.txSignature}`;
    const seen = deps.store.getKv(KEY);
    if (seen === 'done') continue;
    const attempts = seen?.startsWith('n:') ? Number(seen.slice(2)) : 0;
    if (attempts >= max) continue;
    const row = deps.tracker.get(c.txSignature);
    if (!row || row.tradeLeg !== 'ALERT') continue;
    // Hold the per-user buffer slot across the whole candidate (see the parked
    // scan) — acquired atomically before the on-chain read below.
    if (deps.tryAcquireUser && !deps.tryAcquireUser(row.userId)) continue;
    try {
      const failedSig = c.failedSwapSig;
      if (failedSig) {
        const delta = await deps
          .swappedUsdcBySig(failedSig)
          .catch(() => deps.swappedUsdcBySig(failedSig))
          .catch(() => null);
        if (delta === null) {
          // Unreadable (finalization/indexing lag, pruned history) — NOT proof of
          // never-landed. Block non-stickily; re-running from start here would
          // re-swap a principal whose first swap may have already landed.
          deps.store.setKv(KEY, 'blocked:swap_read_failed'); // non-sticky — next scan retries
          continue;
        }
        if (delta > 0n) {
          // The swap LANDED — never re-swap. Repair to the parked-at-burn shape.
          deps.tracker.recordProvenSwap(c.txSignature, deps.nowMs(), failedSig);
          deps.store.updateDeposit(row, row.history.at(-1));
          deps.store.setKv(KEY, 'done'); // ownership moves to the burn scan
          recovered++;
          continue;
        }
        // delta === 0n — proven never-landed: the SOL principal is still ours.
      }
      const held = await deps.solOpsLamports().catch(() => deps.solOpsLamports()).catch(() => 0n);
      const spendable = held - START_FEE_HEADROOM_LAMPORTS;
      if (spendable < MIN_START_LAMPORTS) {
        deps.store.setKv(KEY, 'blocked:insufficient_sol_ops');
        continue;
      }
      const lamports = c.tradeLamports < spendable ? c.tradeLamports : spendable;
      deps.store.setKv(KEY, `n:${attempts + 1}`);
      deps.tracker.resetTradeToPending(c.txSignature, deps.nowMs());
      deps.store.updateDeposit(row, row.history.at(-1));
      const res = await deps.runLegFromStart(row, lamports).catch(() => 'ALERT' as const);
      if (res === 'ACTIVE' || res === 'BUFFERED') {
        deps.store.setKv(KEY, 'done');
        recovered++;
      }
    } finally {
      deps.releaseUser?.(row.userId);
    }
  }
  return recovered;
}

// ----------------------------------------------------- un-valued deposits

export interface UnvaluedRedriveDeps {
  store: FundStore;
  tracker: DepositTracker;
  /** True while a live/redrive leg holds this sig (skip — never double-drive). */
  isLegRunning?(sig: string): boolean;
  /** Atomically claim / release the per-USER buffer slot — re-driving onDeposit
   *  runs a full leg that mutates the shared per-user buffer, so it must be
   *  serialized with any live poll / redrive leg for that user (see RedriveDeps). */
  tryAcquireUser?(userId: string): boolean;
  releaseUser?(userId: string): void;
  /** Re-run the deposit intake (onDeposit) for a row that failed its
   *  at-confirmation valuation. Advances the row on success; on a repeat
   *  valuation failure it re-writes the `deposit_unvalued:` marker itself. */
  redriveDeposit(row: DepositRow): Promise<void>;
}

/** Re-drive deposits stranded at PENDING because their at-confirmation SOL
 *  valuation transiently failed (`deposit_unvalued:<sig>` marker, value =
 *  blockTimeMs). The watcher advances its cursor past the sig and dedups it on
 *  every later poll, so it NEVER re-invokes onDeposit — without this scan one
 *  Pyth/Hermes hiccup strands the deposit's SOL forever ("aparece en cero",
 *  2026-08-13). Guarded: only rows STILL un-captured (both legs
 *  PENDING_SOL_CONFIRM, no `capturing:` marker, not in-flight) are re-driven; a
 *  row that already advanced clears its own stale marker. Returns the count that
 *  advanced this pass. */
export async function redriveUnvaluedDeposits(deps: UnvaluedRedriveDeps): Promise<number> {
  const rows = deps.store.db
    .prepare("SELECT k FROM fund_kv WHERE k LIKE 'deposit_unvalued:%' AND v != ''")
    .all() as Array<{ k: string }>;
  let recovered = 0;
  for (const { k } of rows) {
    const sig = k.slice('deposit_unvalued:'.length);
    const row = deps.tracker.get(sig);
    if (!row) {
      deps.store.setKv(k, ''); // deposit gone — drop the marker
      continue;
    }
    if (row.rexLeg !== 'PENDING_SOL_CONFIRM' || row.tradeLeg !== 'PENDING_SOL_CONFIRM') {
      deps.store.setKv(k, ''); // already advanced past PENDING — stale marker
      continue;
    }
    // A `capturing:` marker or an in-process leg lock means intake is already in
    // flight for this sig. Never launch a second onDeposit against it.
    if (deps.store.getKv(`capturing:${sig}`) || deps.isLegRunning?.(sig)) continue;
    // Claim the per-user buffer slot ATOMICALLY before running onDeposit (which
    // runs a full leg mutating the shared buffer); a busy user is skipped.
    if (deps.tryAcquireUser && !deps.tryAcquireUser(row.userId)) continue;
    try {
      await deps.redriveDeposit(row);
      const after = deps.tracker.get(sig);
      if (after && (after.rexLeg !== 'PENDING_SOL_CONFIRM' || after.tradeLeg !== 'PENDING_SOL_CONFIRM')) {
        deps.store.setKv(k, ''); // valued + advanced — clear the marker
        recovered++;
      }
    } catch {
      deps.store.setKv('deposit_revalue_error', `redrive threw for ${sig}`);
    } finally {
      deps.releaseUser?.(row.userId);
    }
  }
  return recovered;
}

// PRD-MAINNET §2.2 — trade-leg pipeline orchestrator.
// Drives one deposit's trade leg through the FSM with write-through
// persistence and per-step retries (backoff ×5 → ALERT). Every external
// action is an injected seam; the orchestrator owns ONLY sequencing,
// persistence and retry discipline — which is exactly what the tests pin.
//
//   PENDING_SOL_CONFIRM → SWAPPING_USDC   (Jupiter SOL→USDC, deep pool, no TWAP)
//                       → BRIDGING_CCTP   (depositForBurn on Solana)
//                       → ARB_RECEIVED    (attestation + receiveMessage mint)
//                       → HL_DEPOSIT_SENT (native-USDC transfer to Bridge2, ≥5)
//                       → HL_CREDITED     (clearinghouseState polling, NOT the send receipt)
//                       → ACTIVE          (shares issued by the caller's onCredited)
import { backoffMs, MAX_RETRIES, type DepositRow, type DepositTracker } from './deposits.js';
import type { FundStore } from './store.js';

export interface TradeLegDeps {
  tracker: DepositTracker;
  store: FundStore;
  sleep(ms: number): Promise<void>;
  nowMs(): number;
  /** Swap the deposit's SOL half to USDC-SPL. Returns USDC base units + sig.
   *  For USDC-SPL deposits this is the identity (no swap). */
  swapToUsdc(row: DepositRow, lamports: bigint): Promise<{ usdcUnits: bigint; sig: string }>;
  /** §2.5 v2 — OPTIONAL gas slice taken in USDC after the swap: bridges a
   *  small confirmed USDC→native-ETH order to arb_ops so the downstream mint +
   *  Bridge2 send always have gas. Returns the USDC units consumed (0 = buffer
   *  full / skipped). Idempotent inside the seam. */
  gasFromUsdc?(row: DepositRow, usdcUnits: bigint): Promise<bigint>;
  /** §2.2 buffer gate — returns the amount to actually send (0 = park). */
  bufferOrRelease(userId: string, usdc: number): number;
  /** CCTP burn on Solana. Live adapter wired in M6.9 (see cctp.ts header). */
  burnOnSolana(row: DepositRow, usdcUnits: bigint): Promise<{ burnTxSig: string }>;
  /** Attestation + mint on Arbitrum; resolves when minted. */
  attestAndMint(burnTxSig: string): Promise<{ mintTxHash: string }>;
  /** Bridge2 deposit (≥5 USDC enforced inside). */
  hlDeposit(usdcUnits: bigint): Promise<{ txHash: string }>;
  /** Poll until the HL account value reflects the credit (or timeout-throw). */
  waitHlCredit(usdcUnits: bigint): Promise<void>;
  /** Terminal hook: issue shares (§3.3) — runs AFTER HL_CREDITED lands. */
  onCredited(row: DepositRow, usdcUnits: bigint): Promise<void>;
  onAlert?(row: DepositRow, step: string, err: unknown): void;
}

/** Run one step with the §2.2 retry envelope. Returns false when the leg
 *  parked in ALERT (pipeline stops for this deposit). */
async function step<T>(
  deps: TradeLegDeps,
  row: DepositRow,
  name: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  for (;;) {
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (err) {
      const res = deps.tracker.recordFailure(row.txSignature, deps.nowMs(), 'trade');
      deps.store.updateDeposit(row, row.history.at(-1));
      if (res.state === 'ALERT' || res.nextRetryInMs == null) {
        deps.onAlert?.(row, name, err);
        return { ok: false };
      }
      await deps.sleep(res.nextRetryInMs);
    }
  }
}

function advance(deps: TradeLegDeps, row: DepositRow, to: Parameters<DepositTracker['advance']>[1], txHash: string | null): void {
  deps.tracker.advance(row.txSignature, to, deps.nowMs(), txHash);
  deps.store.updateDeposit(row, row.history.at(-1));
}

/**
 * Drive the trade leg for `lamports` (the 50% trade half, already valued).
 *
 * NOT crash-resumable in place: this always starts at step 1, and the bridged
 * amount per external effect is not persisted, so re-invoking a partially-done
 * leg would re-swap/re-burn. A crash mid-bridge is therefore handled at boot by
 * the operator's C2 recovery scan, which parks the deposit in ALERT +
 * `trade_recover:` for manual reconciliation rather than re-driving it. (Full
 * idempotent auto-resume is a tracked follow-up.)
 */
export async function runTradeLeg(
  deps: TradeLegDeps,
  row: DepositRow,
  lamports: bigint,
  /** Redrive resume: the swap already completed (leg reset to SWAPPING_USDC);
   *  start at the gas/buffer stage with the KNOWN swapped USDC amount. With
   *  `burnTxSig`, the BURN also already landed on-chain (sig recovered from
   *  the burn_sent intent marker + verified): skip straight to attestation
   *  with `swappedUsdcUnits` = the units the burn actually consumed. */
  resume?: { swappedUsdcUnits: bigint; burnTxSig?: string },
): Promise<'ACTIVE' | 'ALERT' | 'BUFFERED'> {
  if (resume?.burnTxSig) {
    const sendUnits = resume.swappedUsdcUnits;
    advance(deps, row, 'BRIDGING_CCTP', resume.burnTxSig);
    return runFromAttestation(deps, row, resume.burnTxSig, sendUnits);
  }
  // 1) SOL → USDC (skipped on resume — swapping twice would double-spend)
  let swappedUnits: bigint;
  if (resume) {
    swappedUnits = resume.swappedUsdcUnits;
  } else {
    const swap = await step(deps, row, 'swapToUsdc', () => deps.swapToUsdc(row, lamports));
    if (!swap.ok) return 'ALERT';
    advance(deps, row, 'SWAPPING_USDC', swap.value.sig);
    swappedUnits = swap.value.usdcUnits;
  }

  // 1.5) §2.5 v2 gas slice — carve Arbitrum gas from the swapped USDC so the
  // mint + Bridge2 send are self-funded. Idempotent inside the seam; a skip
  // (0n) is fail-safe: the burn's gas preflight still parks before any harm.
  let gasUnits = 0n;
  if (deps.gasFromUsdc) {
    const gas = await step(deps, row, 'gasFromUsdc', () => deps.gasFromUsdc!(row, swappedUnits));
    if (!gas.ok) return 'ALERT';
    gasUnits = gas.value;
  }

  // 2) §2.2 sub-minimum buffer (fees can drag a small deposit under 5 USDC).
  const usdc = Number(swappedUnits - gasUnits) / 1e6;
  const releaseUsd = deps.bufferOrRelease(row.userId, usdc);
  if (releaseUsd === 0) {
    // BUFFERED: persist the ACCUMULATED buffer (several sub-minimum deposits
    // merge; saving only this deposit's amount would lose the earlier ones).
    // Durable BUFFERED (see TRADE_TRANSITIONS): without this, a restart made
    // the boot recovery park the row as "crashed mid-swap" and the redrive
    // re-buffered the same USDC → phantom release → over-burn (2026-08-12).
    deps.store.saveBuffer(row.userId, deps.tracker.bufferedUsdc(row.userId));
    advance(deps, row, 'BUFFERED', null);
    return 'BUFFERED';
  }
  // RELEASE: the accumulated buffer (prior sub-$5 deposits) folds into THIS leg's
  // burn. `bufferOrRelease` already zeroed the IN-MEMORY buffer, but we must NOT
  // durably persist 0 yet: the burn can still fail or the process can crash
  // during its multi-minute retry window, and the parked-at-burn redrive resumes
  // with only THIS leg's on-chain swap delta — it cannot see `prior`. So persist
  // the PRIOR accumulation (releaseUsd − this leg's usdc) durably; a crash any
  // time before the burn is PROVEN committed then leaves on-disk = prior, and the
  // redrive reconstructs prior + this leg's swap = the exact release. The durable
  // zero is written ONLY once the burn lands, at the top of runFromAttestation
  // (shared by the live path and the burn-landed resume) — 2026-08-13 buffer #2.
  const prior = releaseUsd - usdc;
  deps.store.saveBuffer(row.userId, prior > 0 ? prior : 0);
  const sendUnits = BigInt(Math.round(releaseUsd * 1e6));

  // 3) CCTP burn
  const burn = await step(deps, row, 'burnOnSolana', () => deps.burnOnSolana(row, sendUnits));
  if (!burn.ok) {
    // The burn never confirmed; every dollar (prior + this leg) is still idle in
    // the ops ATA. Restore the IN-MEMORY buffer to prior so fresh deposits
    // re-accumulate correctly (on-disk already holds prior). If the burn actually
    // LANDED (confirm died on a landed burn), the parked-at-burn redrive verifies
    // it on-chain and resumes at attestation — zeroing the buffer there — so a
    // phantom `prior` can never survive a real burn.
    deps.tracker.setBufferedUsdc(row.userId, prior > 0 ? prior : 0);
    return 'ALERT';
  }
  // Burn committed — the released `prior` has left the ATA. Zero the durable
  // buffer BEFORE advancing to BRIDGING_CCTP so no crash-window between the two
  // sqlite commits can leave a phantom `prior` on a leg that boot then parks to
  // manual recovery (excluded from the redrive scans). runFromAttestation zeroes
  // again for the burn-landed resume path (idempotent).
  deps.tracker.setBufferedUsdc(row.userId, 0);
  deps.store.saveBuffer(row.userId, 0);
  advance(deps, row, 'BRIDGING_CCTP', burn.value.burnTxSig);

  return runFromAttestation(deps, row, burn.value.burnTxSig, sendUnits);
}

/** Steps 4-7: attestation → mint → Bridge2 → HL credit → shares. Shared by
 *  the normal pipeline and the burn-landed resume path. */
async function runFromAttestation(
  deps: TradeLegDeps,
  row: DepositRow,
  burnTxSig: string,
  sendUnits: bigint,
): Promise<'ACTIVE' | 'ALERT'> {
  // The burn is COMMITTED on-chain by the time we reach here — live: BRIDGING_CCTP
  // just advanced after a confirmed burn; resume: the parked-at-burn redrive
  // verified a landed burn. The released USDC (including any prior sub-$5 buffer
  // that folded into it) has left the shared ATA, so that buffer is now spent:
  // zero it DURABLY. This is the ONLY place the release-path buffer is zeroed, so
  // a crash before a proven-landed burn always leaves `prior` reconstructable
  // (2026-08-13 buffer #2). Idempotent — a re-entered resume just re-writes 0.
  deps.tracker.setBufferedUsdc(row.userId, 0);
  deps.store.saveBuffer(row.userId, 0);
  // 4) attestation + mint
  const mint = await step(deps, row, 'attestAndMint', () => deps.attestAndMint(burnTxSig));
  if (!mint.ok) return 'ALERT';
  advance(deps, row, 'ARB_RECEIVED', mint.value.mintTxHash);

  // 5) Bridge2 deposit
  const dep = await step(deps, row, 'hlDeposit', () => deps.hlDeposit(sendUnits));
  if (!dep.ok) return 'ALERT';
  advance(deps, row, 'HL_DEPOSIT_SENT', dep.value.txHash);

  // 6) credit confirmed by clearinghouseState polling — never the receipt
  const credit = await step(deps, row, 'waitHlCredit', () => deps.waitHlCredit(sendUnits));
  if (!credit.ok) return 'ALERT';
  advance(deps, row, 'HL_CREDITED', null);

  // 7) shares
  const active = await step(deps, row, 'onCredited', () => deps.onCredited(row, sendUnits));
  if (!active.ok) return 'ALERT';
  advance(deps, row, 'ACTIVE', null);
  deps.store.markFunded(row.userId, deps.nowMs());
  return 'ACTIVE';
}

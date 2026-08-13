// PRD-MAINNET §4 — withdrawal orchestrator.
// Sequencing discipline (each rule is load-bearing and tested):
//   1. Strictly sequential: one withdrawal in flight, global lock (§4.1).
//   2. NEVER close the whole book — free margin first, then proportional
//      reduceOnly limit reductions for the shortfall only.
//   3. Shares burn AFTER fills confirm, at the POST-CLOSE nav — slippage is
//      paid by the withdrawer, never by the remaining holders.
//   4. Stream-A fee (30% per-lot over HWM) settles here, at withdraw.
//   5. Delivery is 100% $REX via the §4.3 waterfall: own units (direct
//      transfer, zero AMM) → treasury at TWAP-30min → market TWAP residual
//      (600s horizon). The platform never sells REX.
import { sharesOf, unitsOf, navPerShare, planWithdraw, type FundLedger, type OpenPosition } from './shares.js';
import { crystallizeLotsB, withdrawFeeUsd } from './fees.js';
import { withdrawRexSources } from './twap.js';
import { usdToRexUnits, REX_BASE, PERF_RATE, PLATFORM_USER_ID } from './types.js';

/** The platform's own ledger account — holds collected stream-A fees as
 *  shares (§3.5) and treasury REX. Never a real user id. */
export { PLATFORM_USER_ID } from './types.js';
import type { FundStore } from './store.js';
import type { TwapBuyResult } from './twapExec.js';

export interface WithdrawComputation {
  shares: number;
  grossUsd: number;
  feeUsd: number;
  /** USD leaving the trading side (gross − fee). */
  netTradingUsd: number;
  /** User's own stream-B units — transferred directly. */
  userUnits: bigint;
}

/** Pure §3.5/§4.1 math for a FULL withdrawal at the CURRENT nav. */
export function computeWithdraw(ledger: FundLedger, userId: string, nav: number): WithdrawComputation {
  if (!(nav > 0)) throw new Error('computeWithdraw: nav <= 0 — ops path');
  const u = ledger.user(userId);
  const shares = sharesOf(u);
  const grossUsd = shares * nav;
  const feeUsd = withdrawFeeUsd(u.lots, nav);
  return {
    shares,
    grossUsd,
    feeUsd,
    netTradingUsd: Math.max(0, grossUsd - feeUsd),
    userUnits: unitsOf(u),
  };
}

export interface WithdrawProgress {
  stage:
    | 'PLANNED'
    | 'REDUCING'
    | 'REDUCED'
    | 'HL_WITHDRAWN'
    | 'BRIDGED'
    | 'CONVERTING'
    | 'DELIVERED';
  detail?: string;
  /** For CONVERTING: TWAP tranche progress passthrough (UI bar §4.3). */
  remainingUsd?: number;
}

export interface WithdrawDeps {
  ledger: FundLedger;
  store: FundStore;
  nowMs(): number;
  /** Live fund equity + free margin + open positions (HL snapshot). */
  fundState(): Promise<{ equity: number; freeMarginUsd: number; positions: OpenPosition[] }>;
  /** Place the §4.1 reduceOnly limit reductions and resolve when filled;
   *  returns realized USD freed (post-slippage). */
  reducePositions(reductions: Array<{ coin: string; reduceSize: number }>): Promise<void>;
  /** HL → Arbitrum → CCTP inverse → Solana; resolves when USDC is back on
   *  Solana in the ops wallet. */
  bridgeBackUsd(amountUsd: number): Promise<void>;
  /** TWAP-30min REX price oracle (never spot, §4.3). */
  rexTwap30Usd(): Promise<number>;
  /** §7.2 immutable binding — drives the stream-B 25/5 split at settlement. */
  referrerOf(userId: string): string | null;
  /** Market TWAP buy of the residual (600s horizon under the hood). */
  marketBuyRex(usd: number, onRemaining: (usd: number) => void): Promise<TwapBuyResult>;
  /** Transfer REX base units from the platform vault to the user's wallet. */
  deliverRexUnits(units: bigint): Promise<{ sig: string }>;
  /** HIGH-3 preflight: throw if the rex-vault can't cover the delivery tx fee +
   *  user-ATA rent. Optional — when absent, delivery failure is still safe
   *  (deliver-then-persist rolls the ledger back), this just fails faster. */
  ensureVaultCanDeliver?(): Promise<void>;
  /** The user's buffered trade half (sub-$5 USDC waiting for the HL minimum).
   *  Withdraw-all claws it back — it is principal, already on Solana (never
   *  bridges, never pays a stream-A fee), converted in the §4.3 waterfall. */
  bufferedUsd?(userId: string): number;
  /** Zero the user's buffer (tracker + store). Called ONLY at the persist
   *  points, so a failed/rolled-back withdrawal leaves it intact for retry. */
  clearBuffer?(userId: string): void;
  /** Treasury REX units reserved for charged-but-unpaid stream-B referrer
   *  earnings — the §4.3 waterfall must never spend them. */
  reservedTreasuryUnits?(): bigint;
  onProgress?(p: WithdrawProgress): void;
}

export interface WithdrawResult {
  withdrawalId: string;
  deliveredUnits: bigint;
  feeUsd: number;
  deliverSig: string | null; // null on a dust (0-unit) close — nothing delivered
}

/**
 * Execute ONE full withdrawal for `userId`. Caller MUST hold both locks:
 * the WithdrawQueue slot (§4.1) and ledger.runExclusive (§3.3).
 */
export async function executeWithdrawal(
  deps: WithdrawDeps,
  withdrawalId: string,
  userId: string,
): Promise<WithdrawResult> {
  const { ledger, store } = deps;
  const st = await deps.fundState();
  const nav = navPerShare(st.equity, ledger.totalShares);
  const comp = computeWithdraw(ledger, userId, nav);
  // Buffered trade half — user principal parked for the HL minimum. It makes
  // an account withdrawable by itself and joins the §4.3 conversion below.
  const bufferedUsd = deps.bufferedUsd?.(userId) ?? 0;
  if (comp.shares <= 0 && comp.userUnits <= 0n && bufferedUsd <= 0) {
    throw new Error('withdraw: nothing to withdraw');
  }
  store.setWithdrawalState(withdrawalId, 'PLANNED');
  deps.onProgress?.({ stage: 'PLANNED' });

  // §4.1 — free margin first, reduce only the shortfall.
  let postNav = nav;
  if (comp.netTradingUsd > 0) {
    const plan = planWithdraw(comp.netTradingUsd, st.freeMarginUsd, st.equity, st.positions);
    if (plan.reductions.length > 0) {
      store.setWithdrawalState(withdrawalId, 'REDUCING');
      deps.onProgress?.({ stage: 'REDUCING' });
      await deps.reducePositions(plan.reductions);
      // Post-close nav: slippage lands on the withdrawer (rule 3).
      const after = await deps.fundState();
      postNav = navPerShare(after.equity, ledger.totalShares);
      deps.onProgress?.({ stage: 'REDUCED' });
    }
  }
  const settled = computeWithdraw(ledger, userId, postNav);

  // Burn AFTER fills, at post-close nav; charge the stream-A fee lots.
  ledger.setLots(userId, []); // full withdrawal: stream-A lots settle here
  ledger.totalShares -= settled.shares;
  if (ledger.totalShares < 1e-9) ledger.totalShares = 0;

  // §3.5 — COLLECT the stream-A performance fee. The withdrawer takes only
  // netTradingUsd out; the feeUsd worth of equity would otherwise accrete to
  // the REMAINING shareholders via NAV (the platform earning nothing). Instead
  // re-mint its equivalent as PLATFORM shares at post-close NAV so the fee is
  // owned by the platform and withdrawable by it — revenue actually collected.
  const earningsA: Parameters<typeof store.saveLedgerWithEarnings>[1] = [];
  if (settled.feeUsd > 0 && postNav > 0) {
    const feeShares = settled.feeUsd / postNav;
    ledger.user(PLATFORM_USER_ID).lots.push({ shares: feeShares, hwmNav: postNav });
    ledger.totalShares += feeShares;
    // §7.5-A — the referrer's 5/30 of the stream-A fee, recorded for the
    // weekly batched REX buy (never a per-referrer market buy here).
    const referrerA = deps.referrerOf(userId);
    if (referrerA) {
      earningsA.push({
        referrerUserId: referrerA,
        inviteeUserId: userId,
        epochId: `wd:${withdrawalId}`,
        stream: 'A',
        // Store the invitee's GROSS stream-A profit — the epoch consumer applies
        // `× PERF_RATE × (5/30)` itself (epochJob owedUsd). Storing the already-
        // discounted share here double-discounted it ~20× (fee = profit×PERF_RATE,
        // so gross profit = feeUsd / PERF_RATE). Consistent with epoch-time rows.
        profitUsd: settled.feeUsd / PERF_RATE,
        unitsRex: 0n, // stream-A pays in USD → REX via the weekly batch buy
        nowMs: deps.nowMs(),
      });
    }
  }
  // Atomic: the fee-mint ledger snapshot + the stream-A referral row land
  // together or not at all (else a crash pays a referrer for an uncharged fee).
  store.saveLedgerWithEarnings(ledger, earningsA);

  if (settled.netTradingUsd > 0) {
    await deps.bridgeBackUsd(settled.netTradingUsd);
    store.setWithdrawalState(withdrawalId, 'BRIDGED');
    deps.onProgress?.({ stage: 'HL_WITHDRAWN' });
    deps.onProgress?.({ stage: 'BRIDGED' });
  }

  // §4.3 — REX conversion waterfall at TWAP-30min, never spot.
  store.setWithdrawalState(withdrawalId, 'CONVERTING');
  const twap30 = await deps.rexTwap30Usd();

  // Stream-B settlement + §4.3 waterfall + the irreversible REX delivery.
  //
  // CRIT-1 (deliver-then-persist): the on-chain delivery is the ONLY irreversible
  // step and it runs BEFORE the burn is persisted. If delivery fails for any
  // reason (rex-vault low on fee-SOL, RPC error, confirmSig false-expire), the
  // user must NOT be zeroed with nothing delivered. Every mutation below is staged
  // in memory only; nothing is written to disk (the §3.5 save above already
  // reflects the user's full REX) until delivery confirms.
  //
  // CRIT-2 (rollback): a throw anywhere in this section restores the snapshot so
  // the live in-memory ledger is never left half-applied (a later successful op
  // would otherwise persist the corruption). Disk is untouched → the withdrawal
  // stays QUEUED/retryable rather than terminal-FAILED-after-burn.
  const acct = ledger.user(userId);
  const referrer = deps.referrerOf(userId);
  const snapUnitLots = acct.unitLots.map((l) => ({ ...l }));
  const snapLots = acct.lots.map((l) => ({ ...l }));
  const snapTreasury = ledger.treasuryUnits;
  const restore = (): void => {
    acct.unitLots = snapUnitLots.map((l) => ({ ...l }));
    acct.lots = snapLots.map((l) => ({ ...l }));
    ledger.treasuryUnits = snapTreasury;
  };

  try {
    // 1) stream-B fee crystallization (in memory). The referrer row is recorded
    //    ONLY after delivery confirms (deferred) — a rolled-back withdrawal must
    //    not leave an orphaned earnings row.
    let referralB: Parameters<FundStore['recordReferralEarning']>[0] | null = null;
    if (unitsOf(acct) > 0n) {
      const b = crystallizeLotsB(acct.unitLots, twap30, referrer != null);
      if (b.unitsFee > 0n) {
        ledger.applyUnitCharge(userId, b.newLots, b.unitsFee);
        if (referrer && b.unitsReferrer > 0n) {
          referralB = {
            referrerUserId: referrer,
            inviteeUserId: userId,
            epochId: `wd:${withdrawalId}`,
            stream: 'B',
            profitUsd: b.profitUsd,
            unitsRex: b.unitsReferrer,
            nowMs: deps.nowMs(),
          };
        }
      }
    }

    // 2) §4.3 waterfall sizing (in memory): own units direct → treasury at oracle
    //    → market residual. Nothing persisted yet.
    const userUnitsAfterFee = unitsOf(acct);
    // Buffered principal joins the conversion here — it never bridged (already
    // on Solana in the ops ATA, which keeps the USDC as float offsetting the
    // vault SOL this conversion spends) and never pays a stream-A fee.
    // Treasury units RESERVED for charged-but-unpaid stream-B referrer
    // earnings are untouchable here — spending them would pay this withdrawal
    // with another user's referrer money.
    // deps.reservedTreasuryUnits reads the DB, which does NOT yet include THIS
    // withdrawal's just-charged stream-B referrer units (recorded only at
    // delivery) — add them explicitly, else this same withdrawal could spend
    // the referrer's cut it just moved into treasury.
    const reservedUnits = (deps.reservedTreasuryUnits?.() ?? 0n) + (referralB?.unitsRex ?? 0n);
    const availTreasury = ledger.treasuryUnits > reservedUnits ? ledger.treasuryUnits - reservedUnits : 0n;
    const src = withdrawRexSources(
      settled.netTradingUsd + bufferedUsd,
      userUnitsAfterFee,
      availTreasury,
      twap30,
      REX_BASE,
    );
    let totalUnits = src.fromUserUnits;
    if (src.fromUserUnits > 0n) {
      ledger.transferUnits(userId, src.fromUserUnits, 'toTreasury'); // debit the user's lots…
      ledger.treasuryUnits -= src.fromUserUnits; // …but these units LEAVE (delivery), not treasury
    }
    if (src.fromTreasuryUnits > 0n) {
      if (src.fromTreasuryUnits > ledger.treasuryUnits) {
        throw new Error('withdraw: treasury under-run'); // guard, never silent
      }
      ledger.treasuryUnits -= src.fromTreasuryUnits;
      totalUnits += src.fromTreasuryUnits;
    }
    if (src.residualUsd > 0.01) {
      const buy = await deps.marketBuyRex(src.residualUsd, (remainingUsd) =>
        deps.onProgress?.({ stage: 'CONVERTING', remainingUsd }),
      );
      if (buy.alert) throw new Error(`withdraw: residual TWAP parked — ${buy.alert}`);
      totalUnits += buy.totalUnits;
    }

    // 3) dust: nothing deliverable (residual floored to 0, no stream-B units).
    //    Persist the (fee) mutation + close clean — no on-chain delivery.
    if (totalUnits === 0n) {
      store.saveLedgerWithEarnings(ledger, referralB ? [referralB] : []);
      if (bufferedUsd > 0) deps.clearBuffer?.(userId); // consumed by this close
      store.setWithdrawalState(withdrawalId, 'DONE');
      deps.onProgress?.({ stage: 'DELIVERED', detail: 'no deliverable units (dust)' });
      return { withdrawalId, deliveredUnits: 0n, feeUsd: settled.feeUsd, deliverSig: null };
    }

    // 4) HIGH-3 preflight: refuse a delivery the vault can't pay fee+rent for
    //    (optional dep). A throw here rolls back cleanly (nothing delivered/burned).
    await deps.ensureVaultCanDeliver?.();

    // 5) durable delivery intent, then DELIVER — the single irreversible step.
    //    The kv survives a crash so the [deliver→persist] window is reconcilable
    //    (idempotent per withdrawalId) instead of silently lost.
    store.setKv(`wd_deliver:${withdrawalId}`, totalUnits.toString());
    const delivered = await deps.deliverRexUnits(totalUnits);

    // 6) delivery CONFIRMED → now it is safe to persist the burn + referral row.
    //    Atomic: a crash between the ledger save and the stream-B row would
    //    leave the referrer's charged units in treasury unseen by the reserve,
    //    and the hourly sweep would confiscate them to the collector.
    store.saveLedgerWithEarnings(ledger, referralB ? [referralB] : []);
    // The buffer was paid out in this delivery — zero it with the persist.
    // (Only here and in the dust close: a throw above leaves it intact.)
    if (bufferedUsd > 0) deps.clearBuffer?.(userId);
    store.setKv(`wd_deliver:${withdrawalId}`, `done:${delivered.sig}`);
    store.setWithdrawalState(withdrawalId, 'DONE');
    deps.onProgress?.({ stage: 'DELIVERED', detail: delivered.sig });
    return {
      withdrawalId,
      deliveredUnits: totalUnits,
      feeUsd: settled.feeUsd,
      deliverSig: delivered.sig,
    };
  } catch (err) {
    restore(); // CRIT-2: undo in-memory mutations; disk untouched since the §3.5 save
    throw err;
  }
}

/** Convenience for quoting the §4.3 residual in units at a given price. */
export function residualUnits(residualUsd: number, priceUsdPerRex: number): bigint {
  return usdToRexUnits(residualUsd, priceUsdPerRex);
}

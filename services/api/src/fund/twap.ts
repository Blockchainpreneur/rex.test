// PRD-MAINNET §1.3 + §4.3 + §5 — TWAP execution planning against the REX
// pool. Hard rule: NO single tranche exceeds 0.5% of the CURRENT reserve
// (re-read before every tranche — it moves with our own buys).

import { DEPOSIT_CAP_RESERVE_FRAC, TRANCHE_RESERVE_FRAC } from './types.js';

export interface TwapPlan {
  nTranches: number;
  /** Base interval seconds BEFORE ±30% randomization. */
  intervalS: number;
  maxTrancheUsd: number;
}

/** Execution ceiling: 240 tranches × 30s floor ≈ 2h worst case. A plan that
 *  cannot fit means the pool is too shallow for the amount — the caller must
 *  hold/queue the flow (visible in product), not silently grind for days. */
export const MAX_TRANCHES = 240;

/** §1.3 (deposits: horizon 300s) / §4.3 (withdraw residual: horizon 600s). */
export function planTwap(amountUsd: number, reserveUsd: number, horizonS: number): TwapPlan {
  if (!(amountUsd > 0)) return { nTranches: 0, intervalS: 0, maxTrancheUsd: 0 };
  if (!(reserveUsd > 0)) throw new Error('planTwap: bad reserve');
  const maxTrancheUsd = reserveUsd * TRANCHE_RESERVE_FRAC;
  const nTranches = Math.ceil(amountUsd / maxTrancheUsd);
  if (nTranches > MAX_TRANCHES) {
    throw new Error(
      `planTwap: ${nTranches} tranches exceeds MAX_TRANCHES=${MAX_TRANCHES} — amount too large for current pool depth`,
    );
  }
  const intervalS = Math.max(30, horizonS / nTranches);
  return { nTranches, intervalS, maxTrancheUsd };
}

/** Size of the NEXT tranche given the freshly re-read reserve. */
export function nextTrancheUsd(remainingUsd: number, currentReserveUsd: number): number {
  return Math.min(remainingUsd, currentReserveUsd * TRANCHE_RESERVE_FRAC);
}

/** §4.3 anti-sandwich — randomize interval ±30% and size ±15%. `r` values in
 *  [0,1) are injected (Jito-bundled execution upstream; no Math.random in
 *  accounting code). The §1.3 hard rule WINS over the jitter: the randomized
 *  size is clamped to 0.5% of the current reserve, so upward jitter on a
 *  cap-sized tranche can never breach the impact ceiling. */
export function randomizeTranche(
  trancheUsd: number,
  intervalS: number,
  rSize: number,
  rInterval: number,
  currentReserveUsd?: number,
): { trancheUsd: number; intervalS: number } {
  const sizeJitter = 1 + (rSize * 2 - 1) * 0.15;
  const intervalJitter = 1 + (rInterval * 2 - 1) * 0.3;
  let size = trancheUsd * sizeJitter;
  if (currentReserveUsd !== undefined) {
    size = Math.min(size, currentReserveUsd * TRANCHE_RESERVE_FRAC);
  }
  return { trancheUsd: size, intervalS: Math.max(1, intervalS * intervalJitter) };
}

/** §5 — dynamic per-user deposit cap while the pool is shallow. */
export function depositCapUsd(reserveUsd: number): number {
  return reserveUsd * DEPOSIT_CAP_RESERVE_FRAC;
}

export interface WithdrawRexSources {
  /** User's own attributed units — transferred as-is, ZERO AMM impact. */
  fromUserUnits: bigint;
  /** Served from treasury inventory at the 30-min TWAP oracle price. */
  fromTreasuryUnits: bigint;
  /** USD that must be bought on-market via §1.3 TWAP (residual only). */
  residualUsd: number;
}

/** §4.3 source cascade for the trading-side USD of a withdrawal. The user's
 *  own REX (source 1) never touches this function — it transfers directly.
 *  Prices here are the TWAP-30min oracle, never spot. */
export function withdrawRexSources(
  tradingUsd: number,
  userUnits: bigint,
  treasuryUnits: bigint,
  twap30PriceUsdPerRex: number,
  rexBase: bigint,
): WithdrawRexSources {
  if (!(twap30PriceUsdPerRex > 0)) throw new Error('withdrawRexSources: bad price');
  const treasuryUsd = (Number(treasuryUnits) / Number(rexBase)) * twap30PriceUsdPerRex;
  const coveredUsd = Math.min(tradingUsd, treasuryUsd);
  const fromTreasuryUnits = BigInt(Math.floor((coveredUsd / twap30PriceUsdPerRex) * Number(rexBase)));
  // Residual computed from the FLOORED units actually served — the flooring
  // shortfall goes to the market leg instead of being silently under-delivered.
  const servedUsd = (Number(fromTreasuryUnits) / Number(rexBase)) * twap30PriceUsdPerRex;
  const residualUsd = Math.max(0, tradingUsd - servedUsd);
  return { fromUserUnits: userUnits, fromTreasuryUnits, residualUsd };
}

// PRD-MAINNET §3.4 — target-position copy engine. Replicate the TARGET
// POSITION, never fills: fill-by-fill replication accumulates drift; the
// target-delta loop corrects it every cycle. Orders are RESTING LIMIT
// orders placed by an HL agent wallet (trade-only permission).

import { HL_DEXES, HL_MIN_ORDER_USD } from './types.js';

/** Leader equity must sum ALL clearinghouses too (§3.4). Throws on a missing
 *  dex — same trap as pool equity: silence hides real leverage. */
export function leaderEquity(accountValueByDex: Record<string, number>): number {
  let sum = 0;
  for (const dex of HL_DEXES) {
    const v = accountValueByDex[dex];
    if (v === undefined || !Number.isFinite(v)) {
      throw new Error(`leaderEquity: missing clearinghouse for dex '${dex || 'default'}'`);
    }
    sum += v;
  }
  return sum;
}

/** tamaño_objetivo = (pos_lider / equity_lider) × equity_total × factor.
 *  `exposureFactor` (default 1.0) is what keeps the pool from inheriting the
 *  leader's leverage — a 273%-exposed leader is scaled, not mirrored. */
export function targetPositionSize(
  leaderPositionSize: number,
  leaderEquityUsd: number,
  poolEquityUsd: number,
  exposureFactor = 1.0,
): number {
  if (!(leaderEquityUsd > 0)) throw new Error('targetPositionSize: bad leader equity');
  return (leaderPositionSize / leaderEquityUsd) * poolEquityUsd * exposureFactor;
}

export interface MirrorOrder {
  coin: string;
  /** Signed delta in coin units (+ buy, − sell), limit order at rest. */
  deltaSize: number;
}

/** delta = objetivo − actual; below $10 notional emit NOTHING (HL floor). */
export function mirrorDelta(
  coin: string,
  targetSize: number,
  currentSize: number,
  markPrice: number,
): MirrorOrder | null {
  const delta = targetSize - currentSize;
  if (Math.abs(delta * markPrice) < HL_MIN_ORDER_USD) return null;
  return { coin, deltaSize: delta };
}

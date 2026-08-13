// PRD-MAINNET §1.3/§4.3 — live TWAP buy executor over the pure planner.
// Discipline encoded here, in order of authority:
//   1. Re-read the reserve before EVERY tranche (it moves with our own buys).
//   2. No tranche exceeds 0.5% of the current reserve — even after jitter.
//   3. A quote whose price impact exceeds the slippage budget ABORTS the
//      tranche and retries next interval. Slippage is NEVER raised to force
//      a fill; too many consecutive aborts parks the flow for ops (ALERT).
//   4. Anti-sandwich: interval ±30%, size ±15% (rand injected — no
//      Math.random in accounting code paths).
import { planTwap, nextTrancheUsd, randomizeTranche } from './twap.js';
import type { JupQuote } from './jupiter.js';

export interface TwapBuyDeps {
  /** Fresh SOL-side reserve in USD (§1.3 "reserva por lado"). */
  readReserveUsd(): Promise<number>;
  /** SOL/USD for sizing the lamports of a USD tranche. */
  solUsd(): Promise<number>;
  /** Jupiter quote for an exact-in SOL amount. */
  quote(lamportsIn: bigint): Promise<JupQuote>;
  /** Sign+send+confirm; returns the EXECUTED output units (from the token
   *  balance delta, not the quote estimate) and the signature. */
  executeSwap(quote: JupQuote): Promise<{ outUnits: bigint; sig: string }>;
  sleep(ms: number): Promise<void>;
  rand(): number;
  onProgress?(ev: TwapProgress): void;
}

export interface TwapProgress {
  kind: 'tranche' | 'skip' | 'done' | 'alert';
  spentUsd: number;
  remainingUsd: number;
  totalUnits: bigint;
  sig?: string;
  detail?: string;
}

export interface TwapBuyResult {
  totalUnits: bigint;
  spentUsd: number;
  tranches: Array<{ sig: string; usd: number; units: bigint }>;
  /** Non-null when the flow parked for ops instead of completing. */
  alert: string | null;
}

const DUST_USD = 0.01;
/** Consecutive impact-aborts before parking (≈ the §2.2 retry cap's spirit). */
export const MAX_CONSECUTIVE_SKIPS = 10;

export async function executeTwapBuy(
  deps: TwapBuyDeps,
  amountUsd: number,
  horizonS: number,
  slippageBps: number,
): Promise<TwapBuyResult> {
  const reserve0 = await deps.readReserveUsd();
  const plan = planTwap(amountUsd, reserve0, horizonS); // throws if pool too shallow
  const tranches: TwapBuyResult['tranches'] = [];
  let remaining = amountUsd;
  let totalUnits = 0n;
  let skips = 0;

  // SEV-2 — a throw mid-loop (RPC hiccup in reserve/pyth/quote/swap) AFTER one
  // or more tranches have filled would otherwise propagate out and discard the
  // credit for REX already bought on-chain (runRexLeg only credits when this
  // fn RETURNS). So any mid-buy error RETURNS with an alert, carrying the REX
  // that actually landed, so the caller always credits it.
  try {
    while (remaining > DUST_USD) {
      const reserveUsd = await deps.readReserveUsd(); // rule 1
      const base = nextTrancheUsd(remaining, reserveUsd); // rule 2
      const jittered = randomizeTranche(base, plan.intervalS, deps.rand(), deps.rand(), reserveUsd);
      const trancheUsd = Math.min(jittered.trancheUsd, remaining);

      const solPrice = await deps.solUsd();
      const lamportsIn = BigInt(Math.floor((trancheUsd / solPrice) * 1e9));
      if (lamportsIn <= 0n) break;

      const quote = await deps.quote(lamportsIn);
      const impact = Number(quote.priceImpactPct);
      if (Number.isFinite(impact) && impact * 10_000 > slippageBps) {
        skips += 1; // rule 3 — abort tranche, never raise slippage
        deps.onProgress?.({
          kind: 'skip',
          spentUsd: amountUsd - remaining,
          remainingUsd: remaining,
          totalUnits,
          detail: `impact ${(impact * 100).toFixed(3)}% > budget`,
        });
        if (skips >= MAX_CONSECUTIVE_SKIPS) {
          const alert = `twap: ${skips} consecutive impact-aborts — parked for ops`;
          deps.onProgress?.({ kind: 'alert', spentUsd: amountUsd - remaining, remainingUsd: remaining, totalUnits, detail: alert });
          return { totalUnits, spentUsd: amountUsd - remaining, tranches, alert };
        }
        await deps.sleep(jittered.intervalS * 1000);
        continue;
      }
      skips = 0;

      const { outUnits, sig } = await deps.executeSwap(quote);
      totalUnits += outUnits;
      remaining -= trancheUsd;
      tranches.push({ sig, usd: trancheUsd, units: outUnits });
      deps.onProgress?.({
        kind: 'tranche',
        spentUsd: amountUsd - remaining,
        remainingUsd: Math.max(0, remaining),
        totalUnits,
        sig,
      });

      if (remaining > DUST_USD) await deps.sleep(jittered.intervalS * 1000); // rule 4
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    const alert = `twap: mid-buy error after ${tranches.length} tranche(s) — ${msg}`;
    deps.onProgress?.({ kind: 'alert', spentUsd: amountUsd - remaining, remainingUsd: remaining, totalUnits, detail: alert });
    return { totalUnits, spentUsd: amountUsd - remaining, tranches, alert };
  }

  deps.onProgress?.({ kind: 'done', spentUsd: amountUsd - remaining, remainingUsd: 0, totalUnits });
  return { totalUnits, spentUsd: amountUsd - Math.max(0, remaining), tranches, alert: null };
}

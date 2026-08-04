// PRD-MAINNET §3.5 + §7.4–§7.6 — dual-stream 30% performance fee over
// individual high-water marks.
//
// Stream A (trading, unified HL account): accrues USD weekly, SETTLES at
// withdraw (§3.5 "se devenga y cobra solo en el withdraw").
// Stream B (REX appreciation): charged IN UNITS at each crystallization —
// the HWM is carried as PRICE PER TOKEN, never total value: the user's unit
// count shrinks every charge, so a total-value HWM double-charges next cycle.

import type { FundLedger } from './shares.js';
import { FEE_UNITS_DEN, PERF_RATE, REFERRER_UNITS_NUM, REX_BASE } from './types.js';

export interface StreamAResult {
  profitUsd: number;
  feeUsd: number;
  newHwmNav: number;
}

/** §7.4 corriente A: profit = shares × (nav − hwm); fee = max(0, 30%). */
export function crystallizeStreamA(shares: number, nav: number, hwmNav: number): StreamAResult {
  const profitUsd = shares * (nav - hwmNav);
  const feeUsd = Math.max(0, profitUsd * PERF_RATE);
  return { profitUsd, feeUsd, newHwmNav: Math.max(hwmNav, nav) };
}

export interface StreamBResult {
  profitUsd: number;
  feeUsd: number;
  /** Total fee in REX base units (floor — never over-charge the user). */
  unitsFee: bigint;
  unitsPlatform: bigint;
  unitsReferrer: bigint;
  newHwmPrice: number;
}

/** Price scale for integer fee math: 1e12 keeps µ-precision on prices in the
 *  1e-4..1e2 USD/token range and makes the §7.4 table land EXACTLY. */
const PRICE_SCALE = 1_000_000_000_000n;

function scalePrice(p: number): bigint {
  return BigInt(Math.round(p * Number(PRICE_SCALE)));
}

/** §7.4 corriente B + §7.5 split. `units` are base units; price is USD/token.
 *  Fee units are computed ENTIRELY in bigint (floor division) — float noise
 *  on a token ledger produces unauditable drift. Negative or flat price vs
 *  HWM ⇒ zero fee, HWM unchanged. */
export function crystallizeStreamB(
  units: bigint,
  priceRex: number,
  hwmPrice: number,
  hasReferrer: boolean,
): StreamBResult {
  const pS = scalePrice(priceRex);
  const hS = scalePrice(hwmPrice);
  if (pS <= 0n) throw new Error('crystallizeStreamB: bad price');
  // profitUsd/feeUsd are DISPLAY/ledger-entry values; Number() may lose ulps
  // past 2^53 — the charged unitsFee below stays pure bigint and exact.
  const profitUsd = Number(units * (pS - hS)) / (Number(PRICE_SCALE) * Number(REX_BASE));
  if (pS <= hS || units === 0n) {
    return {
      profitUsd: Math.min(0, profitUsd), feeUsd: 0, unitsFee: 0n,
      unitsPlatform: 0n, unitsReferrer: 0n, newHwmPrice: Math.max(hwmPrice, priceRex),
    };
  }
  // units_fee = units × Δprice × 30% / price, floored — never over-charges.
  let unitsFee = (units * (pS - hS) * 3n) / (10n * pS);
  if (unitsFee > units) unitsFee = units; // cannot exceed the holding
  const feeUsd = profitUsd * PERF_RATE;
  // §7.5 exact integer split — referrer gets 5/30, platform the REMAINDER so
  // no dust is ever lost or minted.
  const unitsReferrer = hasReferrer ? (unitsFee * REFERRER_UNITS_NUM) / FEE_UNITS_DEN : 0n;
  const unitsPlatform = unitsFee - unitsReferrer;
  return { profitUsd, feeUsd, unitsFee, unitsPlatform, unitsReferrer, newHwmPrice: priceRex };
}

export interface EpochEntry {
  userId: string;
  epochId: string;
  stream: 'A' | 'B';
  profitUsd: number;
  feeUsd: number;
  unitsFee: bigint;
  unitsReferrer: bigint;
  referrerUserId: string | null;
}

export interface EpochResult {
  entries: EpochEntry[];
  /** Stream-A USD owed to referrers this epoch, aggregated — ONE batched
   *  TWAP buy for all of them (§7.5), never one buy per referrer. */
  referrerUsdAggregate: number;
}

/**
 * §7.6 — weekly crystallization job. Idempotent per (user, epoch, stream) via
 * `alreadyCharged`. TRANSACTIONAL: computes every entry first, then applies —
 * a throw mid-computation leaves the ledger untouched (no half-updated HWMs).
 * Prices MUST be 24h TWAPs, never spot (spec: a 1-minute candle must not
 * crystallize a rise that never existed).
 */
export function crystallizeEpoch(
  ledger: FundLedger,
  epochId: string,
  navTwap24h: number,
  rexPriceTwap24h: number,
  referrerOf: (userId: string) => string | null,
  alreadyCharged: (userId: string, epochId: string, stream: 'A' | 'B') => boolean,
): EpochResult {
  interface Planned {
    entry: EpochEntry;
    apply: () => void;
  }
  const planned: Planned[] = [];

  for (const userId of ledger.userIds()) {
    const u = ledger.user(userId);
    const referrer = referrerOf(userId);

    if (!alreadyCharged(userId, epochId, 'A') && u.shares > 0) {
      const a = crystallizeStreamA(u.shares, navTwap24h, u.hwmNav);
      if (a.feeUsd > 0 || a.newHwmNav !== u.hwmNav) {
        planned.push({
          entry: {
            userId, epochId, stream: 'A', profitUsd: a.profitUsd, feeUsd: a.feeUsd,
            unitsFee: 0n, unitsReferrer: 0n, referrerUserId: referrer,
          },
          apply: () => {
            u.hwmNav = a.newHwmNav;
          },
        });
      }
    }

    if (!alreadyCharged(userId, epochId, 'B') && u.rexUnits > 0n) {
      const b = crystallizeStreamB(u.rexUnits, rexPriceTwap24h, u.hwmRexPrice, referrer != null);
      if (b.unitsFee > 0n || b.newHwmPrice !== u.hwmRexPrice) {
        planned.push({
          entry: {
            userId, epochId, stream: 'B', profitUsd: b.profitUsd, feeUsd: b.feeUsd,
            unitsFee: b.unitsFee, unitsReferrer: b.unitsReferrer, referrerUserId: referrer,
          },
          apply: () => {
            u.hwmRexPrice = b.newHwmPrice;
            if (b.unitsFee > 0n) ledger.transferUnits(userId, b.unitsFee, 'toTreasury');
          },
        });
      }
    }
  }

  // Apply phase — nothing above mutated state. §7.6 "transaccional": snapshot
  // the touched accounts + treasury first and roll back on ANY throw, so a
  // half-applied epoch (some HWMs advanced, idempotency never marked) can
  // never double-charge on retry.
  const touched = new Map<string, { hwmNav: number; hwmRexPrice: number; rexUnits: bigint }>();
  for (const p of planned) {
    const u = ledger.user(p.entry.userId);
    if (!touched.has(p.entry.userId)) {
      touched.set(p.entry.userId, { hwmNav: u.hwmNav, hwmRexPrice: u.hwmRexPrice, rexUnits: u.rexUnits });
    }
  }
  const treasuryBefore = ledger.treasuryUnits;
  try {
    for (const p of planned) p.apply();
  } catch (e) {
    for (const [userId, snap] of touched) {
      const u = ledger.user(userId);
      u.hwmNav = snap.hwmNav;
      u.hwmRexPrice = snap.hwmRexPrice;
      u.rexUnits = snap.rexUnits;
    }
    ledger.treasuryUnits = treasuryBefore;
    throw e;
  }

  const entries = planned.map((p) => p.entry).filter((e) => e.feeUsd > 0 || e.unitsFee > 0n);
  const referrerUsdAggregate = entries
    .filter((e) => e.stream === 'A' && e.referrerUserId != null)
    .reduce((s, e) => s + e.feeUsd * (Number(REFERRER_UNITS_NUM) / Number(FEE_UNITS_DEN)), 0);
  return { entries, referrerUsdAggregate };
}

/** §4.1/§3.5 — fee settled at withdraw for stream A on the CURRENT nav. */
export function withdrawFeeUsd(shares: number, nav: number, hwmNav: number): number {
  return crystallizeStreamA(shares, nav, hwmNav).feeUsd;
}

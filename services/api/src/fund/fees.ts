// PRD-MAINNET §3.5 + §7.4–§7.6 — dual-stream 30% performance fee over
// individual high-water marks.
//
// Stream A (trading, unified HL account): accrues USD weekly, SETTLES at
// withdraw (§3.5 "se devenga y cobra solo en el withdraw").
// Stream B (REX appreciation): charged IN UNITS at each crystallization —
// the HWM is carried as PRICE PER TOKEN, never total value: the user's unit
// count shrinks every charge, so a total-value HWM double-charges next cycle.
//
// Marks live PER LOT (spec: "hwm_entrada en el momento de cada depósito").
// The scalar kernels below are the exact §7.4 math for ONE lot; the Lots
// wrappers run them per lot and merge — old capital is never re-taxed below
// its crystallized mark, new capital never inherits an old high mark.

import type { FundLedger, Lot, UnitLot } from './shares.js';
import { sharesOf, unitsOf } from './shares.js';
import { FEE_UNITS_DEN, PERF_RATE, PLATFORM_USER_ID, REFERRER_UNITS_NUM, REX_BASE } from './types.js';

export interface StreamAResult {
  profitUsd: number;
  feeUsd: number;
  newHwmNav: number;
}

/** §7.4 corriente A, single-lot kernel: profit = shares × (nav − hwm). */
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

/** §7.4 corriente B + §7.5 split, single-lot kernel. `units` are base units;
 *  price is USD/token. Fee units are computed ENTIRELY in bigint (floor
 *  division) — float noise on a token ledger produces unauditable drift.
 *  Negative or flat price vs HWM ⇒ zero fee, HWM unchanged. */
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

export interface LotsAResult {
  /** Taxable profit: Σ max(0, per-lot profit) — losses in one lot never
   *  offset another lot's charge (each mark is its own contract). */
  profitUsd: number;
  feeUsd: number;
  /** The CHARGE, in shares at `nav` (feeUsd/nav): `newLots` are already NET of
   *  it. The epoch mints exactly these shares to the platform account, so the
   *  30% is actually collected at crystallization — an HWM that merely
   *  ratchets without a charge confiscates the fee from the platform and
   *  (worse) pays the referrer 5% of a fee never taken. */
  feeShares: number;
  newLots: Lot[];
  changed: boolean;
}

/** Per-lot stream A: every lot below `nav` pays on ITS OWN gap and rises to
 *  the mark; all lots now at `nav` merge into one. Lots above keep waiting. */
export function crystallizeLotsA(lots: Lot[], nav: number): LotsAResult {
  let profitUsd = 0;
  let feeUsd = 0;
  let atNav = 0;
  const kept: Lot[] = [];
  let changed = false;
  for (const l of lots) {
    const r = crystallizeStreamA(l.shares, nav, l.hwmNav);
    if (r.feeUsd > 0 || l.hwmNav === nav) {
      profitUsd += Math.max(0, r.profitUsd);
      feeUsd += r.feeUsd;
      atNav += l.shares;
      if (l.hwmNav !== nav) changed = true;
    } else {
      kept.push(l);
    }
  }
  const feeShares = feeUsd > 0 && nav > 0 ? Math.min(feeUsd / nav, atNav) : 0;
  const netAtNav = atNav - feeShares;
  if (netAtNav > 1e-12) kept.push({ shares: netAtNav, hwmNav: nav });
  return { profitUsd, feeUsd, feeShares, newLots: kept, changed };
}

export interface LotsBResult {
  profitUsd: number;
  feeUsd: number;
  unitsFee: bigint;
  unitsPlatform: bigint;
  unitsReferrer: bigint;
  newLots: UnitLot[];
  changed: boolean;
}

/** Per-lot stream B: each lot below `priceRex` is charged by the exact §7.4
 *  kernel on its own gap (fee deducted from THAT lot's units) and re-marked
 *  at the price; the §7.5 referrer split is taken once over the TOTAL fee so
 *  per-lot flooring never loses referrer dust. */
export function crystallizeLotsB(
  unitLots: UnitLot[],
  priceRex: number,
  hasReferrer: boolean,
): LotsBResult {
  let profitUsd = 0;
  let feeUsd = 0;
  let unitsFee = 0n;
  let atPrice = 0n;
  const kept: UnitLot[] = [];
  let changed = false;
  for (const l of unitLots) {
    const r = crystallizeStreamB(l.units, priceRex, l.hwmPrice, hasReferrer);
    if (r.unitsFee > 0n || l.hwmPrice === priceRex) {
      profitUsd += Math.max(0, r.profitUsd);
      feeUsd += r.feeUsd;
      unitsFee += r.unitsFee;
      atPrice += l.units - r.unitsFee;
      if (l.hwmPrice !== priceRex) changed = true;
    } else {
      kept.push(l);
    }
  }
  if (atPrice > 0n) kept.push({ units: atPrice, hwmPrice: priceRex });
  const unitsReferrer = hasReferrer ? (unitsFee * REFERRER_UNITS_NUM) / FEE_UNITS_DEN : 0n;
  return {
    profitUsd, feeUsd, unitsFee, unitsPlatform: unitsFee - unitsReferrer, unitsReferrer,
    newLots: kept, changed,
  };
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
  /** §3.5 — stream-B PLATFORM REX units accrued this epoch (unitsFee −
   *  unitsReferrer), i.e. the platform's cut to sweep to FEE_COLLECTOR. Referrer
   *  units are excluded (they stay in treasury for referrer payouts). */
  platformUnits: bigint;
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

    if (userId !== PLATFORM_USER_ID && !alreadyCharged(userId, epochId, 'A') && sharesOf(u) > 0) {
      const a = crystallizeLotsA(u.lots, navTwap24h);
      if (a.feeUsd > 0 || a.changed) {
        planned.push({
          entry: {
            userId, epochId, stream: 'A', profitUsd: a.profitUsd, feeUsd: a.feeUsd,
            unitsFee: 0n, unitsReferrer: 0n, referrerUserId: referrer,
          },
          // §3.5 — the charge is REAL: the user's at-nav lot is already net of
          // feeShares; mint exactly those shares to the platform so the 30% is
          // collected at crystallization (totalShares is unchanged: burn==mint).
          apply: () => {
            ledger.setLots(userId, a.newLots);
            if (a.feeShares > 0) {
              const p = ledger.user(PLATFORM_USER_ID);
              const same = p.lots.find((l) => Math.abs(l.hwmNav - navTwap24h) < 1e-12);
              if (same) same.shares += a.feeShares;
              else p.lots.push({ shares: a.feeShares, hwmNav: navTwap24h });
            }
          },
        });
      }
    }

    if (userId !== PLATFORM_USER_ID && !alreadyCharged(userId, epochId, 'B') && unitsOf(u) > 0n) {
      const b = crystallizeLotsB(u.unitLots, rexPriceTwap24h, referrer != null);
      if (b.unitsFee > 0n || b.changed) {
        planned.push({
          entry: {
            userId, epochId, stream: 'B', profitUsd: b.profitUsd, feeUsd: b.feeUsd,
            unitsFee: b.unitsFee, unitsReferrer: b.unitsReferrer, referrerUserId: referrer,
          },
          apply: () => ledger.applyUnitCharge(userId, b.newLots, b.unitsFee),
        });
      }
    }
  }

  // Apply phase — nothing above mutated state. §7.6 "transaccional": snapshot
  // the touched accounts + treasury first and roll back on ANY throw, so a
  // half-applied epoch (some HWMs advanced, idempotency never marked) can
  // never double-charge on retry.
  const touched = new Map<string, { lots: Lot[]; unitLots: UnitLot[] }>();
  // The platform account is mutated by every stream-A charge — snapshot it too.
  if (planned.length > 0) {
    const p = ledger.user(PLATFORM_USER_ID);
    touched.set(PLATFORM_USER_ID, {
      lots: p.lots.map((l) => ({ ...l })),
      unitLots: p.unitLots.map((l) => ({ ...l })),
    });
  }
  for (const p of planned) {
    const u = ledger.user(p.entry.userId);
    if (!touched.has(p.entry.userId)) {
      touched.set(p.entry.userId, {
        lots: u.lots.map((l) => ({ ...l })),
        unitLots: u.unitLots.map((l) => ({ ...l })),
      });
    }
  }
  const treasuryBefore = ledger.treasuryUnits;
  try {
    for (const p of planned) p.apply();
  } catch (e) {
    for (const [userId, snap] of touched) {
      const u = ledger.user(userId);
      u.lots = snap.lots;
      u.unitLots = snap.unitLots;
    }
    ledger.treasuryUnits = treasuryBefore;
    throw e;
  }

  const entries = planned.map((p) => p.entry).filter((e) => e.feeUsd > 0 || e.unitsFee > 0n);
  const referrerUsdAggregate = entries
    .filter((e) => e.stream === 'A' && e.referrerUserId != null)
    .reduce((s, e) => s + e.feeUsd * (Number(REFERRER_UNITS_NUM) / Number(FEE_UNITS_DEN)), 0);
  // §3.5 platform cut of the REX (stream-B) fee = total fee units − referrer units.
  const platformUnits = entries
    .filter((e) => e.stream === 'B')
    .reduce((s, e) => s + (e.unitsFee - e.unitsReferrer), 0n);
  return { entries, referrerUsdAggregate, platformUnits };
}

/** §4.1/§3.5 — fee settled at withdraw for stream A on the CURRENT nav,
 *  summed per lot (each lot pays only above its own mark). */
export function withdrawFeeUsd(lots: Lot[], nav: number): number {
  return crystallizeLotsA(lots, nav).feeUsd;
}

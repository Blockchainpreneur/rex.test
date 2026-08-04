// PRD-MAINNET §3.2–§3.3 + §4.1 — unified-account share accounting.
// Users own SHARES over NAV, never positions. Fund accounting, not per-user
// copy: an HL position cannot be fractioned across thousands of users.
//
// HWMs are PER-LOT (spec: "hwm_entrada en el momento de cada depósito, no
// globalmente"). A single per-user HWM cannot be correct: blending it down
// re-taxes crystallized ground (double-charge), and clamping it up lets new
// capital deposited below the mark ride fee-free (unbounded under-charge).
// Each deposit/purchase opens a lot with its own entry mark; crystallization
// charges each lot on ITS OWN new ground and merges lots that share a mark.

import { HL_DEXES } from './types.js';

/** §3.2 — equity_total = Σ accountValue over ALL clearinghouses + free spot
 *  USDC. Throws if any expected dex is missing from the snapshot: omitting a
 *  builder DEX silently hides real positions (the spec's explicit trap). */
export function equityTotal(
  accountValueByDex: Record<string, number>,
  spotFreeUsdc: number,
): number {
  let sum = 0;
  for (const dex of HL_DEXES) {
    const v = accountValueByDex[dex];
    if (v === undefined || !Number.isFinite(v)) {
      throw new Error(`equityTotal: missing clearinghouse snapshot for dex '${dex || 'default'}'`);
    }
    sum += v;
  }
  if (!Number.isFinite(spotFreeUsdc)) throw new Error('equityTotal: bad spot USDC');
  return sum + spotFreeUsdc;
}

/** §3.3 — NAV per share; bootstrap 1.0 on the first deposit. */
export function navPerShare(equity: number, totalShares: number): number {
  if (totalShares <= 0) return 1.0;
  return equity / totalShares;
}

/** One stream-A stake: shares bought at a NAV entry mark. */
export interface Lot {
  shares: number;
  hwmNav: number;
}

/** One stream-B holding: REX base units with a USD-per-token price mark. */
export interface UnitLot {
  units: bigint;
  hwmPrice: number;
}

export interface UserAccount {
  lots: Lot[];
  unitLots: UnitLot[];
}

export const sharesOf = (u: UserAccount): number => u.lots.reduce((s, l) => s + l.shares, 0);
export const unitsOf = (u: UserAccount): bigint => u.unitLots.reduce((s, l) => s + l.units, 0n);

const HWM_MERGE_EPS = 1e-12;

export interface DepositCredit {
  sharesIssued: number;
  navAtCredit: number;
}

/**
 * In-memory fund ledger. Mutation methods are synchronous (single JS turn),
 * so they cannot interleave; the §3.3 requirement they do NOT cover is the
 * read-modify-write across the ASYNC equity fetch. Callers must wrap
 * fetch-equity + creditDeposit (and plan-withdraw + burn) in `runExclusive`,
 * which chains an actual promise mutex — the account-level lock the spec
 * mandates. The sync guard remains as a tripwire for buggy callers.
 */
export class FundLedger {
  private users = new Map<string, UserAccount>();
  totalShares = 0;
  /** Platform-held units (treasury inventory + stream-B platform fees). */
  treasuryUnits = 0n;
  private locked = false;
  private chain: Promise<unknown> = Promise.resolve();

  /** §3.3 account lock: serializes the WHOLE deposit/withdraw critical
   *  section (equity snapshot + mutation) across async boundaries. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private withLock<T>(fn: () => T): T {
    if (this.locked) throw new Error('fund ledger: concurrent mutation (serialize deposits/withdrawals)');
    this.locked = true;
    try {
      return fn();
    } finally {
      this.locked = false;
    }
  }

  user(id: string): UserAccount {
    let u = this.users.get(id);
    if (!u) {
      u = { lots: [], unitLots: [] };
      this.users.set(id, u);
    }
    return u;
  }

  userIds(): string[] {
    return [...this.users.keys()];
  }

  /** §3.3 — credit a deposit: snapshot NAV at THIS instant, emit shares into
   *  a NEW LOT whose entry mark is that NAV (merging only with an existing
   *  lot at the same mark). Old lots' marks are untouched — no re-taxing, no
   *  fee-free inheritance. */
  creditDeposit(userId: string, usdcCredited: number, equity: number, rexPriceNow: number): DepositCredit {
    void rexPriceNow; // stream-B marks belong to creditRexUnits (kept for API stability)
    return this.withLock(() => {
      if (!(usdcCredited > 0)) throw new Error('creditDeposit: non-positive credit');
      const nav = navPerShare(equity, this.totalShares);
      // Wipeout / bad-debt guard: nav ≤ 0 would issue Infinity/negative shares
      // and destroy the ledger. Issuance halts; ops resolves the fund state.
      if (!(nav > 0) || !Number.isFinite(nav)) {
        throw new Error(`creditDeposit: NAV ${nav} <= 0 (fund wipeout) — issuance halted`);
      }
      const issued = usdcCredited / nav;
      const u = this.user(userId);
      const same = u.lots.find((l) => Math.abs(l.hwmNav - nav) < HWM_MERGE_EPS);
      if (same) same.shares += issued;
      else u.lots.push({ shares: issued, hwmNav: nav });
      this.totalShares += issued;
      return { sharesIssued: issued, navAtCredit: nav };
    });
  }

  /** Attribute purchased REX units (§1.4 TWAP output) as a new unit lot at
   *  the purchase price — its own §7.4 mark, independent of older lots. */
  creditRexUnits(userId: string, units: bigint, priceUsdPerRex: number): void {
    this.withLock(() => {
      if (units < 0n) throw new Error('creditRexUnits: negative');
      if (units === 0n) return;
      const u = this.user(userId);
      const same = u.unitLots.find((l) => Math.abs(l.hwmPrice - priceUsdPerRex) < HWM_MERGE_EPS);
      if (same) same.units += units;
      else u.unitLots.push({ units, hwmPrice: priceUsdPerRex });
    });
  }

  /** §4.1 — burn AFTER fills confirm, with NAV recalculated post-close.
   *  Burns pro-rata across lots (marks unchanged) and keeps
   *  Σ user shares === totalShares under float drift. */
  burnShares(userId: string, shares: number): void {
    this.withLock(() => {
      const u = this.user(userId);
      const held = sharesOf(u);
      if (shares > held + 1e-9) throw new Error('burnShares: exceeds holding');
      const effective = Math.min(shares, held);
      if (held > 0) {
        const frac = effective / held;
        for (const l of u.lots) l.shares -= l.shares * frac;
      }
      u.lots = u.lots.filter((l) => l.shares >= 1e-9);
      this.totalShares -= effective;
      if (this.totalShares < 1e-9) this.totalShares = 0;
    });
  }

  /** Move REX units user ↔ platform. Pro-rata across unit lots (used for
   *  withdrawals/treasury ops — stream-B FEES are charged per-lot by
   *  `applyUnitCharge`, not here). `toUser` into an account with NO existing
   *  lots requires `priceUsdPerRex` — the entry mark for the new lot; a
   *  defaulted mark of 0 would tax the ENTIRE value 30% next epoch. */
  transferUnits(
    userId: string,
    units: bigint,
    direction: 'toTreasury' | 'toUser',
    priceUsdPerRex?: number,
  ): void {
    this.withLock(() => {
      const u = this.user(userId);
      if (direction === 'toTreasury') {
        const held = unitsOf(u);
        if (units > held) throw new Error('transferUnits: exceeds user units');
        let remaining = units;
        for (const l of u.unitLots) {
          if (remaining === 0n) break;
          const take = held > 0n ? (units * l.units) / held : 0n;
          const t = take < remaining ? take : remaining;
          l.units -= t;
          remaining -= t;
        }
        // pro-rata flooring residue comes off the first non-empty lot
        for (const l of u.unitLots) {
          if (remaining === 0n) break;
          const t = l.units < remaining ? l.units : remaining;
          l.units -= t;
          remaining -= t;
        }
        u.unitLots = u.unitLots.filter((l) => l.units > 0n);
        this.treasuryUnits += units;
      } else {
        if (units > this.treasuryUnits) throw new Error('transferUnits: exceeds treasury');
        // Validate the credit FIRST — a throw after the debit would strand
        // the units outside both ledgers.
        this.creditRexUnitsUnlocked(userId, units, priceUsdPerRex);
        this.treasuryUnits -= units;
      }
    });
  }

  private creditRexUnitsUnlocked(userId: string, units: bigint, priceUsdPerRex?: number): void {
    const u = this.user(userId);
    // Units returned from treasury carry no gain basis of their own here;
    // park them at the user's highest existing mark (never lowers any mark).
    // A drained account has no mark to inherit — the caller MUST supply the
    // current price; silently defaulting to 0 is a 30%-of-everything charge.
    const top = u.unitLots.reduce((m, l) => Math.max(m, l.hwmPrice), 0);
    const mark = top > 0 ? top : priceUsdPerRex ?? 0;
    if (!(mark > 0)) throw new Error('transferUnits toUser: account has no unit lots — priceUsdPerRex required');
    const same = u.unitLots.find((l) => Math.abs(l.hwmPrice - mark) < HWM_MERGE_EPS);
    if (same) same.units += units;
    else u.unitLots.push({ units, hwmPrice: mark });
  }

  /** Replace a user's stream-A lots (epoch crystallization commit). */
  setLots(userId: string, lots: Lot[]): void {
    this.user(userId).lots = lots;
  }

  /** Commit a stream-B charge: new lots + fee units into the treasury. */
  applyUnitCharge(userId: string, newLots: UnitLot[], unitsFee: bigint): void {
    const u = this.user(userId);
    u.unitLots = newLots.filter((l) => l.units > 0n);
    this.treasuryUnits += unitsFee;
  }
}

export interface OpenPosition {
  coin: string;
  /** Signed size in coin units (long +, short −). */
  size: number;
  price: number;
}

export interface WithdrawPlan {
  amountUsd: number;
  fromFreeMargin: number;
  /** Per-position limit-order reductions (coin units, sign of the position). */
  reductions: { coin: string; reduceSize: number }[];
}

/** §4.1 — NEVER close the whole book. Free margin first; only the shortfall
 *  reduces every open position pro-rata by `fraccion`. */
export function planWithdraw(
  amountUsd: number,
  freeMarginUsd: number,
  equity: number,
  positions: OpenPosition[],
): WithdrawPlan {
  if (!(amountUsd > 0)) throw new Error('planWithdraw: non-positive amount');
  if (freeMarginUsd >= amountUsd) {
    return { amountUsd, fromFreeMargin: amountUsd, reductions: [] };
  }
  // Explicit wipeout signal (not a generic math error): withdrawals against a
  // dead book need the ops liquidation path, never a silent bad plan.
  if (!(equity > 0)) throw new Error('planWithdraw: fund equity <= 0 (wipeout) — ops liquidation required');
  const shortfall = amountUsd - freeMarginUsd;
  const fraction = shortfall / equity;
  if (!(fraction > 0) || fraction > 1) throw new Error('planWithdraw: bad fraction');
  return {
    amountUsd,
    fromFreeMargin: freeMarginUsd,
    reductions: positions.map((p) => ({ coin: p.coin, reduceSize: p.size * fraction })),
  };
}

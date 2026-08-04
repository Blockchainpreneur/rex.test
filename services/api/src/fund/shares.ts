// PRD-MAINNET §3.2–§3.3 + §4.1 — unified-account share accounting.
// Users own SHARES over NAV, never positions. Fund accounting, not per-user
// copy: an HL position cannot be fractioned across thousands of users.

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

export interface UserAccount {
  shares: number;
  /** §3.5/§7.4 stream-A HWM: NAV-per-share at entry / last crystallization. */
  hwmNav: number;
  /** §7.4 stream-B HWM: USD price PER REX TOKEN — never total value. */
  hwmRexPrice: number;
  /** §1.4 — REX base units attributed to this user. Integer, never float. */
  rexUnits: bigint;
}

export interface DepositCredit {
  sharesIssued: number;
  navAtCredit: number;
}

/**
 * In-memory fund ledger with SERIALIZED mutations (§3.3: simultaneous credits
 * must snapshot NAV atomically — one lock per unified account). Persistence
 * wraps this core; the invariants live here so they are testable in isolation.
 */
export class FundLedger {
  private users = new Map<string, UserAccount>();
  totalShares = 0;
  /** Platform-held units (treasury inventory + stream-B platform fees). */
  treasuryUnits = 0n;
  private locked = false;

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
      u = { shares: 0, hwmNav: 0, hwmRexPrice: 0, rexUnits: 0n };
      this.users.set(id, u);
    }
    return u;
  }

  userIds(): string[] {
    return [...this.users.keys()];
  }

  /** §3.3 — credit a deposit: snapshot NAV at THIS instant, emit shares.
   *  hwm_entrada is recorded per deposit (share-weighted merge if the user
   *  already holds shares), never globally. */
  creditDeposit(userId: string, usdcCredited: number, equity: number, rexPriceNow: number): DepositCredit {
    return this.withLock(() => {
      if (!(usdcCredited > 0)) throw new Error('creditDeposit: non-positive credit');
      const nav = navPerShare(equity, this.totalShares);
      const issued = usdcCredited / nav;
      const u = this.user(userId);
      // Share-weighted HWM entry so a fresh deposit at nav>hwm never owes fees
      // on ground it did not gain, and never dilutes prior HWM either.
      u.hwmNav = u.shares + issued > 0
        ? (u.hwmNav * u.shares + nav * issued) / (u.shares + issued)
        : nav;
      if (u.hwmRexPrice <= 0) u.hwmRexPrice = rexPriceNow;
      u.shares += issued;
      this.totalShares += issued;
      return { sharesIssued: issued, navAtCredit: nav };
    });
  }

  /** Attribute purchased REX units (§1.4 TWAP output) to the user's ledger. */
  creditRexUnits(userId: string, units: bigint, priceUsdPerRex: number): void {
    this.withLock(() => {
      if (units < 0n) throw new Error('creditRexUnits: negative');
      const u = this.user(userId);
      // Weighted-average the B-stream HWM entry across purchases (price basis).
      const prev = u.rexUnits;
      u.hwmRexPrice = prev + units > 0n
        ? (u.hwmRexPrice * Number(prev) + priceUsdPerRex * Number(units)) / Number(prev + units)
        : priceUsdPerRex;
      u.rexUnits = prev + units;
    });
  }

  /** §4.1 — burn AFTER fills confirm, with NAV recalculated post-close. */
  burnShares(userId: string, shares: number): void {
    this.withLock(() => {
      const u = this.user(userId);
      if (shares > u.shares + 1e-9) throw new Error('burnShares: exceeds holding');
      u.shares = Math.max(0, u.shares - shares);
      this.totalShares = Math.max(0, this.totalShares - shares);
    });
  }

  /** Move REX units user → platform (stream-B fee, §7.5) or platform → user. */
  transferUnits(userId: string, units: bigint, direction: 'toTreasury' | 'toUser'): void {
    this.withLock(() => {
      const u = this.user(userId);
      if (direction === 'toTreasury') {
        if (units > u.rexUnits) throw new Error('transferUnits: exceeds user units');
        u.rexUnits -= units;
        this.treasuryUnits += units;
      } else {
        if (units > this.treasuryUnits) throw new Error('transferUnits: exceeds treasury');
        this.treasuryUnits -= units;
        u.rexUnits += units;
      }
    });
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
  const shortfall = amountUsd - freeMarginUsd;
  const fraction = shortfall / equity;
  if (!(fraction > 0) || fraction > 1) throw new Error('planWithdraw: bad fraction');
  return {
    amountUsd,
    fromFreeMargin: freeMarginUsd,
    reductions: positions.map((p) => ({ coin: p.coin, reduceSize: p.size * fraction })),
  };
}

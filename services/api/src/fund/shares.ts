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
      // Wipeout / bad-debt guard: nav ≤ 0 would issue Infinity/negative shares
      // and destroy the ledger. Issuance halts; ops resolves the fund state.
      if (!(nav > 0) || !Number.isFinite(nav)) {
        throw new Error(`creditDeposit: NAV ${nav} <= 0 (fund wipeout) — issuance halted`);
      }
      const issued = usdcCredited / nav;
      const u = this.user(userId);
      // HWM on new deposits: blend share-weighted, but NEVER downward — a
      // deposit below the crystallized HWM must not re-expose already-taxed
      // ground (§7.4 anti-double-charge). The cost of the max() is only that
      // fresh capital deposited below HWM rides fee-free back up to it —
      // platform-side, bounded, and the defensible direction.
      const blended = u.shares + issued > 0
        ? (u.hwmNav * u.shares + nav * issued) / (u.shares + issued)
        : nav;
      u.hwmNav = u.shares > 0 ? Math.max(u.hwmNav, blended) : nav;
      if (u.hwmRexPrice <= 0) u.hwmRexPrice = rexPriceNow;
      u.shares += issued;
      this.totalShares += issued;
      return { sharesIssued: issued, navAtCredit: nav };
    });
  }

  /** Attribute purchased REX units (§1.4 TWAP output) to the user's ledger.
   *  Same §7.4 rule as hwmNav: the price HWM NEVER moves down on a purchase —
   *  DCA-ing below a crystallized HWM must not re-expose taxed ground. */
  creditRexUnits(userId: string, units: bigint, priceUsdPerRex: number): void {
    this.withLock(() => {
      if (units < 0n) throw new Error('creditRexUnits: negative');
      const u = this.user(userId);
      const prev = u.rexUnits;
      if (prev === 0n) {
        u.hwmRexPrice = priceUsdPerRex;
      } else if (priceUsdPerRex > u.hwmRexPrice && prev + units > 0n) {
        // Blending only ever RAISES the basis (new units bought above HWM
        // should not be taxed from the old, lower HWM). Number() here is
        // display-precision only when holdings exceed 2^53 base units; the
        // blend is monotone up so the failure mode is a slightly LOWER new
        // HWM within float ulp — never below the previous HWM (clamped).
        const blended =
          (u.hwmRexPrice * Number(prev) + priceUsdPerRex * Number(units)) / Number(prev + units);
        u.hwmRexPrice = Math.max(u.hwmRexPrice, blended);
      }
      u.rexUnits = prev + units;
    });
  }

  /** §4.1 — burn AFTER fills confirm, with NAV recalculated post-close.
   *  Burns the EFFECTIVE amount from both the user and the total so
   *  Σ user.shares === totalShares survives float drift; sub-epsilon
   *  residue snaps to zero. */
  burnShares(userId: string, shares: number): void {
    this.withLock(() => {
      const u = this.user(userId);
      if (shares > u.shares + 1e-9) throw new Error('burnShares: exceeds holding');
      const effective = Math.min(shares, u.shares);
      u.shares -= effective;
      this.totalShares -= effective;
      if (u.shares < 1e-9) u.shares = 0;
      if (this.totalShares < 1e-9) this.totalShares = 0;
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

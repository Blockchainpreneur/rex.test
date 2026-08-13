// S9: these are the ONLY shapes the API may emit. No open-position or REX-specific
// fields exist in any of them — the schema cannot represent them (PRD §7, A9).

export interface TradePublic {
  id: number;
  mint: string;
  symbol: string;
  strategyName: string;
  entryTs: number;
  exitTs: number;
  durationS: number;
  pnlPct: number;
  sizeSol: number;
  matchedMs: number;
  sigEntry: string;
  sigExit: string;
}

/** Live leader strategy — Hyperliquid-tracked, address NEVER exposed. */
/** User's Hyperliquid strategy pool (§2.4b): the USDC half of deposits,
 *  shared across all leader copies. Aggregates only — no coins, no addresses. */
export interface HlPoolPublic {
  funded: boolean;
  usdcFree: number;
  equityUsd: number;
  /** USD credited from deposits — its SOL backing sits in the vault on
   *  devnet; UI subtracts it from "available" to avoid double counting. */
  creditedUsd: number;
  realizedUsd: number;
  unrealizedUsd: number;
  perLeader: { leaderId: number; openNotionalUsd: number; unrealizedUsd: number; copies: number }[];
}

export interface LeaderPublic {
  id: number;
  name: string;
  icon: string;
  desc: string;
  active: boolean;
  /** window PnL in USD */
  pnl: { d1: number; d7: number; d30: number; all: number };
  /** window return % (PnL over equity at window start) — the headline figure */
  pnlPct: { d1: number; d7: number; d30: number; all: number };
  /** cumulative PnL series per window (USD) */
  series: { d1: number[]; d7: number[]; d30: number[]; all: number[] };
  /** best closed operations of the last 30 days, ranked by return % */
  bestWins: { coin: string; side: string; pnlUsd: number; pnlPct: number; ts: number }[];
}

export interface StrategyPublic {
  id: number;
  name: string;
  /** HL leader id this strategy mirrors on the Home tab (display join only) */
  leaderId?: number;
  riskBand: 0 | 1 | 2;
  roi7d: number;
  winRate: number;
  capacityPct: number;
  active: boolean;
  accepting: boolean;
  spark: number[];
  spark30: number[];
  lastTrades: TradePublic[];
}

export interface VaultPublic {
  exists: boolean;
  owner: string;
  pda: string;
  freeSol: number;
  allocBySid: Record<string, number>;
  deployedBySid: Record<string, number>; // aggregate lamports only (A9)
  lossCarryBySid: Record<string, number>;
  realizedPnlSol: number;
  totalBalanceLamports: number; // free + open basis + REX at cost — single opaque number
  /** Aggregate lamports the owner can withdraw now (free SOL + converted
   *  value at the live pool price). Withdrawals pay out in $REX (§2.4). */
  withdrawableLamports: number;
  claimableSol: number;
  referredBy: boolean;
}

export interface ReferralsPublic {
  code: string;
  url: string;
  invited: number;
  active: number;
  lifetimeSol: number;
  claimableSol: number;
}

export type StreamMsg =
  | { type: 'trade'; payload: TradePublic }
  | { type: 'balance'; payload: { totalBalanceLamports: number; freeSol: number } }
  | { type: 'claim'; payload: { claimableSol: number } };

export type PrepareKind =
  | 'deposit_init' | 'withdraw' | 'withdraw_with_unwind' | 'withdraw_rex' | 'subscribe'
  | 'set_allocation' | 'unsubscribe' | 'claim';

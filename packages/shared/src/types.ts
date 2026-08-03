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

export interface StrategyPublic {
  id: number;
  name: string;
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
  | 'deposit_init' | 'withdraw' | 'withdraw_with_unwind' | 'subscribe'
  | 'set_allocation' | 'unsubscribe' | 'claim';

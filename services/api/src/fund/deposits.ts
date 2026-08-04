// PRD-MAINNET §1.1 + §2.2 — deposit intake + async pipeline state machines.
// The §1.2 split produces TWO independent legs per deposit — the REX leg
// (swap half into $REX) and the trade leg (bridge half to HL) — each with its
// own FSM, retries, and ALERT escape, because either can fail while the other
// succeeds. Retries back off exponentially to a hard cap of 5, then the leg
// parks in ALERT for manual ops.
//
// Persistence boundary: this class holds the invariants (legal transitions,
// idempotency, buffering) IN MEMORY for testability; the M6 integration MUST
// back it with the sqlite rows (UNIQUE tx_signature, transition log) before
// real funds flow — a process restart on the in-memory form loses dedup.

import { HL_MIN_DEPOSIT_USDC } from './types.js';

export const TRADE_LEG_STATES = [
  'PENDING_SOL_CONFIRM',
  'SWAPPING_USDC',
  'BRIDGING_CCTP',
  'ARB_RECEIVED',
  'HL_DEPOSIT_SENT',
  'HL_CREDITED',
  'ACTIVE',
  'ALERT',
] as const;
export type TradeLegState = (typeof TRADE_LEG_STATES)[number];

export const REX_LEG_STATES = ['PENDING_SOL_CONFIRM', 'SWAPPING_REX', 'REX_SETTLED', 'ALERT'] as const;
export type RexLegState = (typeof REX_LEG_STATES)[number];

/** Back-compat union (§2.2 diagram states). */
export type DepositState = TradeLegState | RexLegState;

/** §2.2 — the ONLY legal transitions per leg. ACTIVE requires HL_CREDITED
 *  (confirmed by clearinghouseState polling, never by the send receipt). */
const TRADE_TRANSITIONS: Record<TradeLegState, TradeLegState[]> = {
  PENDING_SOL_CONFIRM: ['SWAPPING_USDC', 'ALERT'],
  SWAPPING_USDC: ['BRIDGING_CCTP', 'ALERT'],
  BRIDGING_CCTP: ['ARB_RECEIVED', 'ALERT'],
  ARB_RECEIVED: ['HL_DEPOSIT_SENT', 'ALERT'],
  HL_DEPOSIT_SENT: ['HL_CREDITED', 'ALERT'],
  HL_CREDITED: ['ACTIVE', 'ALERT'],
  ACTIVE: [],
  ALERT: [],
};

const REX_TRANSITIONS: Record<RexLegState, RexLegState[]> = {
  PENDING_SOL_CONFIRM: ['SWAPPING_REX', 'ALERT'],
  SWAPPING_REX: ['REX_SETTLED', 'ALERT'],
  REX_SETTLED: [], // success-terminal; failures exit via SWAPPING_REX → ALERT
  ALERT: [],
};

export function canTransition(from: TradeLegState, to: TradeLegState): boolean {
  return TRADE_TRANSITIONS[from].includes(to);
}

export function canTransitionRex(from: RexLegState, to: RexLegState): boolean {
  return REX_TRANSITIONS[from].includes(to);
}

export interface TransitionRecord {
  leg: 'trade' | 'rex';
  state: DepositState;
  atMs: number;
  txHash: string | null;
}

export interface DepositRow {
  userId: string;
  mint: string;
  amountRaw: bigint;
  txSignature: string;
  slot: number;
  blockTimeMs: number;
  tradeLeg: TradeLegState;
  rexLeg: RexLegState;
  history: TransitionRecord[];
  retries: number;
  rexRetries: number;
}

export const MAX_RETRIES = 5;

/** Exponential backoff for pipeline retries: 2^n × base, n = retry index. */
export function backoffMs(retryIndex: number, baseMs = 5_000): number {
  return baseMs * 2 ** Math.min(retryIndex, MAX_RETRIES);
}

/**
 * §1.1 — intake registry. Idempotent on tx_signature: reprocessing the same
 * signature NEVER credits twice (unique-key semantics). Confirmation is at
 * `finalized` upstream — a `confirmed`-only credit can vanish in a reorg
 * after shares were already emitted.
 */
export class DepositTracker {
  private bySig = new Map<string, DepositRow>();
  /** §2.2 — sub-minimum credits buffer until they clear 5 USDC combined. */
  private bufferUsdcByUser = new Map<string, number>();

  /** Returns the row if newly registered, null if the signature was seen. */
  register(
    row: Omit<DepositRow, 'tradeLeg' | 'rexLeg' | 'history' | 'retries' | 'rexRetries'>,
  ): DepositRow | null {
    if (this.bySig.has(row.txSignature)) return null;
    const full: DepositRow = {
      ...row,
      tradeLeg: 'PENDING_SOL_CONFIRM',
      rexLeg: 'PENDING_SOL_CONFIRM',
      history: [
        { leg: 'trade', state: 'PENDING_SOL_CONFIRM', atMs: row.blockTimeMs, txHash: row.txSignature },
        { leg: 'rex', state: 'PENDING_SOL_CONFIRM', atMs: row.blockTimeMs, txHash: row.txSignature },
      ],
      retries: 0,
      rexRetries: 0,
    };
    this.bySig.set(row.txSignature, full);
    return full;
  }

  get(txSignature: string): DepositRow | undefined {
    return this.bySig.get(txSignature);
  }

  advance(txSignature: string, to: TradeLegState, atMs: number, txHash: string | null): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('advance: unknown deposit');
    if (!canTransition(row.tradeLeg, to)) {
      throw new Error(`advance: illegal ${row.tradeLeg} → ${to}`);
    }
    row.tradeLeg = to;
    row.history.push({ leg: 'trade', state: to, atMs, txHash });
    return row;
  }

  advanceRex(txSignature: string, to: RexLegState, atMs: number, txHash: string | null): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('advanceRex: unknown deposit');
    if (!canTransitionRex(row.rexLeg, to)) {
      throw new Error(`advanceRex: illegal ${row.rexLeg} → ${to}`);
    }
    row.rexLeg = to;
    row.history.push({ leg: 'rex', state: to, atMs, txHash });
    return row;
  }

  /** A step failed on one leg: bump that leg's retries; at MAX_RETRIES the
   *  LEG (not the whole deposit) parks in ALERT — the other leg proceeds. */
  recordFailure(
    txSignature: string,
    atMs: number,
    leg: 'trade' | 'rex' = 'trade',
  ): { state: DepositState; nextRetryInMs: number | null } {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('recordFailure: unknown deposit');
    // Terminal legs are immutable: a settled/active/alerted leg must never be
    // retried (double-swap) nor demoted to ALERT — the FSM forbids both.
    const cur = leg === 'trade' ? row.tradeLeg : row.rexLeg;
    if (cur === 'ALERT' || cur === 'ACTIVE' || cur === 'REX_SETTLED') {
      return { state: cur, nextRetryInMs: null };
    }
    const retries = leg === 'trade' ? (row.retries += 1) : (row.rexRetries += 1);
    if (retries >= MAX_RETRIES) {
      if (leg === 'trade') row.tradeLeg = 'ALERT';
      else row.rexLeg = 'ALERT';
      row.history.push({ leg, state: 'ALERT', atMs, txHash: null });
      return { state: 'ALERT', nextRetryInMs: null };
    }
    return { state: leg === 'trade' ? row.tradeLeg : row.rexLeg, nextRetryInMs: backoffMs(retries) };
  }

  /** §2.2 sub-minimum buffer. Returns the amount to SEND now (0 if still
   *  under the HL minimum) — never forwards a below-minimum deposit. */
  bufferOrRelease(userId: string, usdcNet: number): number {
    const buffered = (this.bufferUsdcByUser.get(userId) ?? 0) + usdcNet;
    if (buffered < HL_MIN_DEPOSIT_USDC) {
      this.bufferUsdcByUser.set(userId, buffered);
      return 0;
    }
    this.bufferUsdcByUser.set(userId, 0);
    return buffered;
  }

  bufferedUsdc(userId: string): number {
    return this.bufferUsdcByUser.get(userId) ?? 0;
  }
}

/**
 * §4.1 — withdrawal queue: strictly sequential, one global lock. Concurrent
 * withdrawals against the same book over-close positions.
 */
export class WithdrawQueue {
  private queue: string[] = [];
  private processing: string | null = null;

  enqueue(withdrawId: string): number {
    this.queue.push(withdrawId);
    return this.queue.length;
  }

  /** Take the next withdrawal; throws if one is already in flight. */
  begin(): string | null {
    if (this.processing) throw new Error('withdraw queue: one already in flight (global lock)');
    this.processing = this.queue.shift() ?? null;
    return this.processing;
  }

  finish(withdrawId: string): void {
    if (this.processing !== withdrawId) throw new Error('withdraw queue: finish out of order');
    this.processing = null;
  }
}

// PRD-MAINNET §1.1 + §2.2 — deposit intake + async pipeline state machine.
// This is asynchronous and it FAILS: every transition is persisted with
// timestamp + tx hash; retries back off exponentially to a hard cap of 5,
// then the deposit parks in ALERT for manual ops.

import { HL_MIN_DEPOSIT_USDC } from './types.js';

export const DEPOSIT_STATES = [
  'PENDING_SOL_CONFIRM',
  'SWAPPING_REX',
  'REX_SETTLED',
  'SWAPPING_USDC',
  'BRIDGING_CCTP',
  'ARB_RECEIVED',
  'HL_DEPOSIT_SENT',
  'HL_CREDITED',
  'ACTIVE',
  'ALERT',
] as const;
export type DepositState = (typeof DEPOSIT_STATES)[number];

/** §2.2 — the ONLY legal transitions. The REX leg and the trade leg advance
 *  independently after confirmation; ACTIVE requires HL_CREDITED (confirmed
 *  by clearinghouseState polling, never by the send receipt). */
const TRANSITIONS: Record<DepositState, DepositState[]> = {
  PENDING_SOL_CONFIRM: ['SWAPPING_REX', 'SWAPPING_USDC', 'ALERT'],
  SWAPPING_REX: ['REX_SETTLED', 'ALERT'],
  REX_SETTLED: [],
  SWAPPING_USDC: ['BRIDGING_CCTP', 'ALERT'],
  BRIDGING_CCTP: ['ARB_RECEIVED', 'ALERT'],
  ARB_RECEIVED: ['HL_DEPOSIT_SENT', 'ALERT'],
  HL_DEPOSIT_SENT: ['HL_CREDITED', 'ALERT'],
  HL_CREDITED: ['ACTIVE', 'ALERT'],
  ACTIVE: [],
  ALERT: [],
};

export function canTransition(from: DepositState, to: DepositState): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface TransitionRecord {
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
  tradeLeg: DepositState;
  history: TransitionRecord[];
  retries: number;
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
  register(row: Omit<DepositRow, 'tradeLeg' | 'history' | 'retries'>): DepositRow | null {
    if (this.bySig.has(row.txSignature)) return null;
    const full: DepositRow = {
      ...row,
      tradeLeg: 'PENDING_SOL_CONFIRM',
      history: [{ state: 'PENDING_SOL_CONFIRM', atMs: row.blockTimeMs, txHash: row.txSignature }],
      retries: 0,
    };
    this.bySig.set(row.txSignature, full);
    return full;
  }

  get(txSignature: string): DepositRow | undefined {
    return this.bySig.get(txSignature);
  }

  advance(txSignature: string, to: DepositState, atMs: number, txHash: string | null): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('advance: unknown deposit');
    if (!canTransition(row.tradeLeg, to)) {
      throw new Error(`advance: illegal ${row.tradeLeg} → ${to}`);
    }
    row.tradeLeg = to;
    row.history.push({ state: to, atMs, txHash });
    return row;
  }

  /** A step failed: bump retries; at MAX_RETRIES the deposit goes to ALERT. */
  recordFailure(txSignature: string, atMs: number): { state: DepositState; nextRetryInMs: number | null } {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('recordFailure: unknown deposit');
    row.retries += 1;
    if (row.retries >= MAX_RETRIES) {
      row.tradeLeg = 'ALERT';
      row.history.push({ state: 'ALERT', atMs, txHash: null });
      return { state: 'ALERT', nextRetryInMs: null };
    }
    return { state: row.tradeLeg, nextRetryInMs: backoffMs(row.retries) };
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

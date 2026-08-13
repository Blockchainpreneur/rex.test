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
  'BUFFERED',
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
  SWAPPING_USDC: ['BRIDGING_CCTP', 'BUFFERED', 'ALERT'],
  BRIDGING_CCTP: ['ARB_RECEIVED', 'ALERT'],
  ARB_RECEIVED: ['HL_DEPOSIT_SENT', 'ALERT'],
  HL_DEPOSIT_SENT: ['HL_CREDITED', 'ALERT'],
  HL_CREDITED: ['ACTIVE', 'ALERT'],
  ACTIVE: [],
  // Success-terminal for THIS row: its USDC waits in the buffer and bridges
  // under the LATER deposit that pushes the accumulated buffer over the HL
  // minimum. Durable so recovery scans never mistake it for a mid-swap crash
  // and re-count its USDC (real-money over-burn 2026-08-12).
  BUFFERED: [],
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

  /** OPS-level redrive reset (§2.2 recovery): a trade leg parked in ALERT
   *  whose swap ALREADY completed but whose burn never fired may be reset to
   *  SWAPPING_USDC so runTradeLeg can resume at the burn with the known USDC.
   *  Guarded hard — any other shape throws: never resets a leg that burned
   *  (double-bridge) or that never swapped (nothing to resume). */
  resetTradeToSwapped(txSignature: string, atMs: number): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('resetTradeToSwapped: unknown deposit');
    if (row.tradeLeg !== 'ALERT') throw new Error('resetTradeToSwapped: leg not parked in ALERT');
    const swapped = row.history.some((h) => h.leg === 'trade' && h.state === 'SWAPPING_USDC');
    const burned = row.history.some((h) => h.leg === 'trade' && h.state === 'BRIDGING_CCTP');
    if (!swapped) throw new Error('resetTradeToSwapped: swap never completed');
    if (burned) throw new Error('resetTradeToSwapped: burn already fired — never re-drive past a burn');
    row.tradeLeg = 'SWAPPING_USDC';
    row.retries = 0;
    row.history.push({ leg: 'trade', state: 'SWAPPING_USDC', atMs, txHash: null });
    return row;
  }

  /** §2.2 recovery: re-arm an ALERT trade leg that NEVER completed a swap
   *  (no SWAPPING_USDC-with-hash, no burn) back to PENDING_SOL_CONFIRM so
   *  runTradeLeg can re-run from the top with the recorded principal. The
   *  caller MUST have proven on-chain that the failed swap did not land. */
  resetTradeToPending(txSignature: string, atMs: number): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('resetTradeToPending: unknown deposit');
    if (row.tradeLeg !== 'ALERT') throw new Error('resetTradeToPending: leg not parked in ALERT');
    if (row.history.some((h) => h.leg === 'trade' && h.state === 'BRIDGING_CCTP')) {
      throw new Error('resetTradeToPending: burn already fired — never re-drive past a burn');
    }
    if (row.history.some((h) => h.leg === 'trade' && h.state === 'SWAPPING_USDC' && h.txHash)) {
      throw new Error('resetTradeToPending: a swap landed — that shape belongs to resetTradeToSwapped');
    }
    row.tradeLeg = 'PENDING_SOL_CONFIRM';
    row.retries = 0;
    row.history.push({ leg: 'trade', state: 'PENDING_SOL_CONFIRM', atMs, txHash: null });
    return row;
  }

  /** §2.2 recovery: record a PROVEN-landed swap for an ALERT leg that is
   *  missing its SWAPPING_USDC transition (the send raced a crash/expiry but
   *  landed on-chain). Leaves the leg parked in ALERT — but now in the EXACT
   *  parked-at-burn shape the burn redrive owns, which resumes it with the
   *  swap's on-chain USDC delta. */
  recordProvenSwap(txSignature: string, atMs: number, swapSig: string): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('recordProvenSwap: unknown deposit');
    if (row.tradeLeg !== 'ALERT') throw new Error('recordProvenSwap: leg not parked in ALERT');
    if (row.history.some((h) => h.leg === 'trade' && h.state === 'BRIDGING_CCTP')) {
      throw new Error('recordProvenSwap: burn already fired');
    }
    if (row.history.some((h) => h.leg === 'trade' && h.state === 'SWAPPING_USDC' && h.txHash)) {
      throw new Error('recordProvenSwap: a swap transition already exists');
    }
    row.history.push({ leg: 'trade', state: 'SWAPPING_USDC', atMs, txHash: swapSig });
    return row;
  }

  /** §2.2 recovery: a swap that BROADCAST (swap_sent marker) but crashed before
   *  the SWAPPING_USDC advance leaves the leg at PENDING_SOL_CONFIRM with zero
   *  trade transitions — the unstarted scan would blindly RE-SWAP. Once proven
   *  landed on-chain, fold the row into the parked-at-burn shape (advance
   *  PENDING→SWAPPING_USDC(sig)→ALERT) so the burn redrive resumes it with the
   *  swap's exact USDC delta instead of re-swapping the principal. Guarded: only
   *  a fresh PENDING leg with no prior trade transition qualifies. */
  recordProvenSwapFromPending(txSignature: string, atMs: number, swapSig: string): DepositRow {
    const row = this.bySig.get(txSignature);
    if (!row) throw new Error('recordProvenSwapFromPending: unknown deposit');
    if (row.tradeLeg !== 'PENDING_SOL_CONFIRM') {
      throw new Error('recordProvenSwapFromPending: leg not at PENDING_SOL_CONFIRM');
    }
    if (row.history.some((h) => h.leg === 'trade' && h.state !== 'PENDING_SOL_CONFIRM')) {
      throw new Error('recordProvenSwapFromPending: a trade transition already exists');
    }
    row.history.push({ leg: 'trade', state: 'SWAPPING_USDC', atMs, txHash: swapSig });
    row.tradeLeg = 'ALERT';
    row.retries = 0;
    row.history.push({ leg: 'trade', state: 'ALERT', atMs, txHash: null });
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

  /** Withdraw-all clawback: the buffer was paid out in $REX — zero it. */
  clearBuffer(userId: string): void {
    this.bufferUsdcByUser.set(userId, 0);
  }

  /** Restore an accumulated buffer after an optimistic release whose burn then
   *  FAILED — `bufferOrRelease` already zeroed it, but the USDC never left the
   *  ATA, so the prior accumulation must not be lost (2026-08-12). */
  setBufferedUsdc(userId: string, usdc: number): void {
    this.bufferUsdcByUser.set(userId, usdc);
  }

  /** M6 persistence hydrate — rebuild from sqlite rows on process start.
   *  States/histories/retry counters are adopted as-persisted: the FSM
   *  already vetted every recorded transition when it happened, and dedup
   *  MUST survive restarts (the in-memory-only form loses it, which is the
   *  exact failure mode the header warns about). Throws on duplicate sigs. */
  restore(rows: DepositRow[], buffers: Iterable<[string, number]>): void {
    for (const row of rows) {
      if (this.bySig.has(row.txSignature)) {
        throw new Error(`restore: duplicate tx_signature ${row.txSignature}`);
      }
      this.bySig.set(row.txSignature, row);
    }
    for (const [userId, usdc] of buffers) this.bufferUsdcByUser.set(userId, usdc);
  }

  /** All rows (persistence snapshot / ops surface). */
  rows(): DepositRow[] {
    return [...this.bySig.values()];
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

// TS mirror of programs/rexfun_vault/src/fee.rs — PRD §1.1, all divisions floor.
// BigInt throughout; lamports. Source of truth is the Rust module; keep in lockstep.
import { PERF_BPS, REFERRAL_BPS, WAC_SCALE } from './constants.js';

export interface PositionState { qty: bigint; wac: bigint } // wac ×1e9
export interface SellOutcome {
  realized: bigint; // signed
  taxable: bigint;
  toCollector: bigint;
  toReferrer: bigint;
  userCredit: bigint;
  lossCarryAfter: bigint;
}

export function applyBuy(pos: PositionState, qty: bigint, lamportsIn: bigint): PositionState {
  if (qty === 0n) return pos;
  const wac = (pos.qty * pos.wac + lamportsIn * WAC_SCALE) / (pos.qty + qty); // floor
  return { qty: pos.qty + qty, wac };
}

export function applySell(
  pos: PositionState,
  qty: bigint,
  grossLamports: bigint,
  lossCarry: bigint,
  hasReferrer: boolean,
): { pos: PositionState; out: SellOutcome } {
  const basis = (qty * pos.wac) / WAC_SCALE; // floor
  const realized = grossLamports - basis; // signed
  let taxable = 0n, toCollector = 0n, toReferrer = 0n, lossCarryAfter = lossCarry;
  if (realized > 0n) {
    taxable = realized > lossCarry ? realized - lossCarry : 0n;
    // §1.1 v2: user always pays PERF_BPS total; referrer paid FROM it.
    const collectorBps = hasReferrer ? PERF_BPS - REFERRAL_BPS : PERF_BPS;
    toCollector = (taxable * collectorBps) / 10_000n;
    toReferrer = hasReferrer ? (taxable * REFERRAL_BPS) / 10_000n : 0n;
    lossCarryAfter = lossCarry - (lossCarry < realized ? lossCarry : realized);
  } else {
    lossCarryAfter = lossCarry + -realized;
  }
  const userCredit = grossLamports - toCollector - toReferrer; // I1 exact by construction (A7)
  return {
    pos: { qty: pos.qty - qty, wac: pos.qty - qty === 0n ? 0n : pos.wac },
    out: { realized, taxable, toCollector, toReferrer, userCredit, lossCarryAfter },
  };
}

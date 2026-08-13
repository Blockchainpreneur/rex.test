// PRD-MAINNET §0 — constants + shared types for the mainnet fund core.
// Pure logic module: nothing here may be imported by route handlers that
// serialize responses (CLAUDE.md: no REX data on any API surface).

export const REX_MINT_MAINNET = 'CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump';
// USDC mints. Overridable so the CCTP certification harness (and any devnet
// run) can target devnet USDC (`FUND_USDC_SOL_MINT`) / Arb-Sepolia USDC
// (`FUND_USDC_ARB`) without a code edit. Defaults are the mainnet mints; the
// devnet VALUES come from Circle's docs (never guessed here).
export const USDC_SOL_MINT = process.env.FUND_USDC_SOL_MINT ?? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_ARB = process.env.FUND_USDC_ARB ?? '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'; // native, NOT USDC.e

/** REX base units per token (6 decimals). Ledger amounts are ALWAYS bigint
 *  base units — a float in a 6-decimal ledger produces unauditable drift. */
export const REX_DECIMALS = 6;
export const REX_BASE = 10n ** BigInt(REX_DECIMALS);

/** HL clearinghouses that MUST all be queried for equity (§3.2). '' = default.
 *  Omitting a builder DEX hides real positions without any error. */
export const HL_DEXES = ['', 'xyz', 'flx', 'vntl', 'hyna', 'km', 'abcd', 'cash', 'para', 'mkts'] as const;

export const HL_MIN_DEPOSIT_USDC = 5;
export const HL_MIN_ORDER_USD = 10;

export const PERF_RATE = 0.3; // 30% total on HWM profit (§3.5)
export const REFERRER_UNITS_NUM = 5n; // 5/30 of the fee units → referrer (§7.5)
export const FEE_UNITS_DEN = 30n;

/** §3.5 — the platform's internal ledger id. Stream-A fees are collected as
 *  shares minted to this account (at withdraw AND at every epoch
 *  crystallization); never a wallet, never withdrawable by a user. */
export const PLATFORM_USER_ID = '__platform__';

/** §3.5 — external platform-fee COLLECTOR. Every performance-fee platform cut
 *  (REX-appreciation units + HL-trading profit) is swept here ON-CHAIN,
 *  immediately at crystallization. Referrer cuts are NOT swept here (they stay
 *  in treasury for referrer payouts). Env override is ops-only; never a user
 *  wallet, never mint-level data. */
export const FEE_COLLECTOR =
  process.env.FUND_FEE_COLLECTOR ?? '4ZduREH5hsowxBEDhQdUkDxgAJxPWadeK2mVA3gam9Wf';

export const TRANCHE_RESERVE_FRAC = 0.005; // §1.3 hard rule: ≤0.5% of reserve per tranche
export const DEPOSIT_CAP_RESERVE_FRAC = 0.02; // §5 dynamic per-user cap
export const FUND_SPLIT = 0.5; // §1.2

/** Convert a USD amount to REX base units at a USD-per-REX price (floor). */
export function usdToRexUnits(usd: number, priceUsdPerRex: number): bigint {
  if (!(priceUsdPerRex > 0) || !Number.isFinite(usd) || usd <= 0) return 0n;
  // Scale through integers to avoid float drift on the ledger boundary.
  return BigInt(Math.floor((usd / priceUsdPerRex) * Number(REX_BASE)));
}

/** Value of REX base units in USD at a USD-per-REX price. */
export function rexUnitsToUsd(units: bigint, priceUsdPerRex: number): number {
  return (Number(units) / Number(REX_BASE)) * priceUsdPerRex;
}

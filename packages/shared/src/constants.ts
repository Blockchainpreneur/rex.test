import { PublicKey } from '@solana/web3.js';

export const REXFUN_VAULT_PROGRAM_ID = new PublicKey('AnaAkEFCfU3BK4QnPq9PqkXLgK8ZhbQ1vFDbk4nuPPR2');
export const TEST_AMM_PROGRAM_ID = new PublicKey('BaFepAr14EsgngXvXRqcYbkHNM3fjhobdwABTqyw8CBi');

export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const MIN_RESERVE_LAMPORTS = 10_000_000n; // 0.01 SOL rent buffer
export const MIN_ALLOCATION_LAMPORTS = 1_000_000n; // 0.001 SOL — no funding minimum (user directive 2026-08-04)
export const DUST_FLOOR_LAMPORTS = 1_000_000n; // 0.001 SOL buy skip (devnet default; engine env-tunable)
export const PERF_BPS = 3000n; // TOTAL performance fee on taxable (§1.1 v2)
export const REFERRAL_BPS = 500n;
export const COPY_CAP_USD = 750;

// Funding split v2 (§2.4b, user directive 2026-08-03): every SOL deposit
// auto-splits — half secured in $REX on Solana, half credited as USDC to the
// Hyperliquid strategy pool that copies the leader wallets.
export const FUND_SPLIT_REX = 0.5;
export const FUND_SPLIT_HL = 0.5;
// The ONLY split copy allowed in-app (deposit sheet line, verbatim):
export const REX_SPLIT_LINE = 'Auto-split: 50% secured in $REX · 50% USDC to live strategies';
export const WAC_SCALE = 1_000_000_000n; // wac ×1e9

// PRD §1.4 — the ONLY fee copy allowed anywhere in UI/marketing:
export const FEE_DISCLOSURE = 'Variable performance fee on profits — you never pay on losses.';
export const PAUSE_COPY = 'Pausing stops new entries; exits keep mirroring';

// PRD-MAINNET M6 — mainnet arming gate + secrets layout.
// CLAUDE.md hard rule: NETWORK=devnet default; mainnet requires BOTH
// NETWORK=mainnet AND MAINNET_CONFIRM=1. Anything that signs, sends, or
// spends on mainnet MUST check MAINNET_ARMED first; persistence and pure
// logic run regardless (they hold no keys and touch no chain).
import path from 'node:path';
import { ENV, REPO_ROOT } from '../env.js';

export const MAINNET_ARMED = ENV.NETWORK === 'mainnet' && ENV.MAINNET_CONFIRM === '1';

/** Absolute path to the fund sqlite db (FUND_DB_PATH is repo-root-relative). */
export const FUND_DB_ABS_PATH = path.isAbsolute(ENV.FUND_DB_PATH)
  ? ENV.FUND_DB_PATH
  : path.join(REPO_ROOT, ENV.FUND_DB_PATH);

/** Mainnet key material layout — ALL under gitignored .keys/, never printed,
 *  never committed, never sent in any response. Files may be absent until the
 *  user provisions them (M6.9 runbook); loaders must fail closed. */
export const MAINNET_KEYS_DIR = path.join(REPO_ROOT, '.keys', 'mainnet');
export const MAINNET_KEY_PATHS = {
  /** HD master seed for per-user deposit addresses (§1.1). */
  masterSeed: path.join(MAINNET_KEYS_DIR, 'master_seed.json'),
  /** Platform REX vault wallet (§1.4 custody; never sells). */
  rexVault: path.join(MAINNET_KEYS_DIR, 'rex_vault.json'),
  /** Solana ops wallet funding swaps/bridge sends. */
  solOps: path.join(MAINNET_KEYS_DIR, 'sol_ops.json'),
  /** Arbitrum wallet for CCTP mint + HL bridge deposits (§2.1). */
  arbOps: path.join(MAINNET_KEYS_DIR, 'arb_ops.json'),
  /** HL AGENT wallet (trade-only) — the master HL key never touches this
   *  server (§3.4). */
  hlAgent: path.join(MAINNET_KEYS_DIR, 'hl_agent.json'),
} as const;

// Root .env.local contract per INTERFACES §4. Values validated once at startup.
import { config as loadDotenv } from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { REXFUN_VAULT_PROGRAM_ID, TEST_AMM_PROGRAM_ID } from '@rexfun/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../../..');

loadDotenv({ path: path.join(REPO_ROOT, '.env.local') });

const EnvSchema = z.object({
  NETWORK: z.string().default('devnet'),
  RPC_HTTP_URL: z.string().default('https://api.devnet.solana.com'),
  RPC_WS_URL: z.string().optional(),
  PROGRAM_ID: z.string().default(REXFUN_VAULT_PROGRAM_ID.toBase58()),
  TEST_AMM_ID: z.string().default(TEST_AMM_PROGRAM_ID.toBase58()),
  REX_MINT: z.string().optional(),
  FEE_COLLECTOR_PUBKEY: z.string().optional(),
  DB_PATH: z.string().default('data/rex.db'),
  API_PORT: z.coerce.number().int().default(4100),
  COPY_CAP_USD: z.coerce.number().default(750),
  // Fee bps are NOT env-tunable here on purpose: the API mirrors the on-chain
  // program via @rexfun/shared constants — an env override would silently
  // desync the preview from what the program actually charges.
  SOL_PRICE_USD: z.coerce.number().default(150),
  // M6 mainnet fund (PRD-MAINNET). Both gates must be set for any live
  // integration to arm; absent ⇒ pure-logic/persistence only.
  MAINNET_CONFIRM: z.string().optional(),
  FUND_DB_PATH: z.string().default('data/fund.db'),
});

export type Env = z.infer<typeof EnvSchema>;

export const ENV: Env = EnvSchema.parse(process.env);

/** Absolute path to the sqlite db (DB_PATH is repo-root-relative). */
export const DB_ABS_PATH = path.isAbsolute(ENV.DB_PATH)
  ? ENV.DB_PATH
  : path.join(REPO_ROOT, ENV.DB_PATH);

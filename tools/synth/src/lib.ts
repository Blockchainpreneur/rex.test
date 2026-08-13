/**
 * lib.ts — shared plumbing for boot.ts / leader.ts / run-all.ts.
 *
 * - env loading (.env.local via dotenv, with devnet defaults so boot works pre-.env)
 * - keypair load/create (.keys/, chmod 600)
 * - connection factory with a global ≤5 rps throttle (public devnet RPC)
 * - sendAndConfirm with 429 backoff + blockhash-expiry retries
 * - SPL helpers (create mint, ATA, mint-to, balances)
 * - test_amm ix builders (init_pool / swap / add_liquidity / remove_liquidity
 *   — account orders per INTERFACES.md §3)
 * - rexfun_vault admin ix builders (init_config / register_strategy /
 *   register_executor — see ACCOUNT ORDER ASSUMPTION note below)
 *
 * All amounts are BigInt lamports / raw token units (9 decimals).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as dotenvConfig } from 'dotenv';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type AccountMeta,
  type Commitment,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import {
  REXFUN_VAULT_PROGRAM_ID,
  TEST_AMM_PROGRAM_ID,
  LAMPORTS_PER_SOL,
  configPda,
  strategyPda,
  poolPda,
} from '@rexfun/shared';
import { BorshWriter, buildAnchorIx } from './anchorIx.js';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url)); // tools/synth/src
export const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
export const KEYS_DIR = path.join(REPO_ROOT, '.keys');
export const STRATEGIES_JSON_PATH = path.join(KEYS_DIR, 'strategies.json');
export const ROOT_ENV_PATH = path.join(REPO_ROOT, '.env.local');
export const WEB_ENV_PATH = path.join(REPO_ROOT, 'apps', 'web', '.env.local');

export const KEY_FILES = {
  ops: '.keys/ops_dev.json',
  collector: '.keys/collector_dev.json',
  executor: '.keys/executor_dev.json',
  referrer: '.keys/referrer_dev.json',
  strategy1: '.keys/strategy_dev_1.json',
  strategy2: '.keys/strategy_dev_2.json',
  strategy3: '.keys/strategy_dev_3.json',
} as const;

// ---------------------------------------------------------------------------
// Env (INTERFACES.md §4 contract; defaults let boot run before .env.local exists)
// ---------------------------------------------------------------------------

export interface SynthEnv {
  network: string;
  rpcHttpUrl: string;
  rpcWsUrl: string;
  poolDepthSol: number; // POOL_DEPTH_SOL, default 0.5 (budget: ops_dev holds ~10 devnet SOL; INTERFACES.md example shows 2 — override via env when funds allow)
  minPoolSol: number; // MIN_POOL_SOL, default 0.25
  solPriceUsd: number; // SOL_PRICE_USD, default 150
  strategySol: number; // STRATEGY_SOL, default 0.8 — leader funding target (budget-constrained)
  opsBufferSol: number; // OPS_BUFFER_SOL, default 1 — SOL kept in ops for the human tester's Phantom
  leaderIntervalS: number; // LEADER_INTERVAL_S, default 20
  apiPort: number;
  dbPath: string;
  copyCapUsd: number;
  perfBps: number;
  referralBps: number;
}

let envLoaded = false;

export function loadEnv(): SynthEnv {
  if (!envLoaded) {
    dotenvConfig({ path: ROOT_ENV_PATH, override: false });
    envLoaded = true;
  }
  const num = (name: string, dflt: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return dflt;
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`env ${name}=${raw} is not a number`);
    return v;
  };
  const str = (name: string, dflt: string): string => {
    const raw = process.env[name];
    return raw === undefined || raw === '' ? dflt : raw;
  };
  return {
    network: str('NETWORK', 'devnet'),
    rpcHttpUrl: str('RPC_HTTP_URL', 'https://api.devnet.solana.com'),
    rpcWsUrl: str('RPC_WS_URL', 'wss://api.devnet.solana.com/'),
    poolDepthSol: num('POOL_DEPTH_SOL', 0.5),
    minPoolSol: num('MIN_POOL_SOL', 0.25),
    solPriceUsd: num('SOL_PRICE_USD', 150),
    strategySol: num('STRATEGY_SOL', 0.8),
    opsBufferSol: num('OPS_BUFFER_SOL', 1),
    leaderIntervalS: num('LEADER_INTERVAL_S', 20),
    apiPort: num('API_PORT', 4100),
    dbPath: str('DB_PATH', 'data/rex.db'),
    copyCapUsd: num('COPY_CAP_USD', 750),
    perfBps: num('PERF_BPS', 3000),
    referralBps: num('REFERRAL_BPS', 500),
  };
}

export function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
}

export function lamportsToSolStr(lamports: bigint): string {
  const whole = lamports / LAMPORTS_PER_SOL;
  const frac = lamports % LAMPORTS_PER_SOL;
  return `${whole.toString()}.${frac.toString().padStart(9, '0').replace(/0+$/, '') || '0'}`;
}

// ---------------------------------------------------------------------------
// Keypairs
// ---------------------------------------------------------------------------

export function keyPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(REPO_ROOT, rel);
}

export function loadKeypair(relOrAbs: string): Keypair {
  const p = keyPath(relOrAbs);
  const raw: unknown = JSON.parse(readFileSync(p, 'utf8'));
  if (!Array.isArray(raw)) throw new Error(`keyfile ${p} is not a JSON array`);
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

/** Create the keypair file if missing (idempotent). chmod 600. */
export function loadOrCreateKeypair(relOrAbs: string): Keypair {
  const p = keyPath(relOrAbs);
  if (existsSync(p)) return loadKeypair(p);
  mkdirSync(path.dirname(p), { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)));
  chmodSync(p, 0o600);
  console.log(`[keys] created ${relOrAbs} → ${kp.publicKey.toBase58()}`);
  return kp;
}

// ---------------------------------------------------------------------------
// Connection + throttle (public devnet RPC: keep ≤5 rps globally)
// ---------------------------------------------------------------------------

const MIN_RPC_GAP_MS = 210; // ~4.7 rps
let nextRpcSlot = 0;

export function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/** Await before every RPC round-trip we originate. Serializes to ≤5 rps. */
export async function rpcGate(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextRpcSlot);
  nextRpcSlot = at + MIN_RPC_GAP_MS;
  if (at > now) await sleep(at - now);
}

export function getConnection(commitment: Commitment = 'confirmed'): Connection {
  const env = loadEnv();
  return new Connection(env.rpcHttpUrl, { commitment, wsEndpoint: env.rpcWsUrl });
}

function is429(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes('429') || msg.toLowerCase().includes('too many requests');
}

/** Retry helper: aggressive backoff on 429, a few retries on anything else. */
export async function withRetries<T>(label: string, fn: () => Promise<T>, maxAttempts = 6): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rpcGate();
      return await fn();
    } catch (e) {
      lastErr = e;
      const rate = is429(e);
      if (!rate && attempt >= 3) break; // non-429: max 3 tries
      const backoff = rate ? Math.min(1000 * 2 ** attempt, 15000) : 750 * attempt;
      console.warn(
        `[retry] ${label} attempt ${attempt}/${maxAttempts} failed (${rate ? '429' : 'error'}): ` +
          `${e instanceof Error ? e.message : String(e)} — backing off ${backoff}ms`,
      );
      await sleep(backoff);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label}: ${String(lastErr)}`);
}

export async function getBalanceLamports(conn: Connection, pk: PublicKey): Promise<bigint> {
  const n = await withRetries(`getBalance(${pk.toBase58().slice(0, 6)})`, () => conn.getBalance(pk));
  return BigInt(n);
}

export async function getAccountInfoRetry(
  conn: Connection,
  pk: PublicKey,
): Promise<Awaited<ReturnType<Connection['getAccountInfo']>>> {
  return withRetries(`getAccountInfo(${pk.toBase58().slice(0, 6)})`, () => conn.getAccountInfo(pk));
}

export async function accountExists(conn: Connection, pk: PublicKey): Promise<boolean> {
  return (await getAccountInfoRetry(conn, pk)) !== null;
}

// ---------------------------------------------------------------------------
// sendAndConfirm with retries
// ---------------------------------------------------------------------------

export async function sendTx(
  conn: Connection,
  ixs: TransactionInstruction[],
  payer: Keypair,
  extraSigners: Keypair[],
  label: string,
): Promise<string> {
  const maxAttempts = 5;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rpcGate();
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight });
      tx.add(...ixs);
      tx.sign(payer, ...extraSigners);
      await rpcGate();
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
      await rpcGate();
      const conf = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      if (conf.value.err !== null) {
        throw new Error(`${label}: tx ${sig} failed on-chain: ${JSON.stringify(conf.value.err)}`);
      }
      return sig;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      const retryable =
        is429(e) ||
        msg.includes('block height exceeded') ||
        msg.includes('Blockhash not found') ||
        msg.includes('was not confirmed') ||
        msg.toLowerCase().includes('timed out') ||
        msg.toLowerCase().includes('fetch failed');
      if (!retryable || attempt === maxAttempts) {
        throw e instanceof Error ? e : new Error(`${label}: ${msg}`);
      }
      const backoff = is429(e) ? Math.min(1500 * 2 ** attempt, 20000) : 1500 * attempt;
      console.warn(`[tx] ${label} attempt ${attempt}/${maxAttempts} failed: ${msg} — retrying in ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label} failed`);
}

// ---------------------------------------------------------------------------
// SPL helpers (9 decimals everywhere)
// ---------------------------------------------------------------------------

export const TOKEN_DECIMALS = 9;

export function ata(owner: PublicKey, mint: PublicKey): PublicKey {
  // allowOwnerOffCurve=true: pool/vault PDAs also own ATAs
  return getAssociatedTokenAddressSync(mint, owner, true);
}

export function ensureAtaIx(payer: PublicKey, owner: PublicKey, mint: PublicKey): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(payer, ata(owner, mint), owner, mint);
}

/** Create a fresh SPL mint (9 decimals, mint authority = payer). Returns the mint pubkey. */
export async function createMint(conn: Connection, payer: Keypair, label: string): Promise<PublicKey> {
  const mintKp = Keypair.generate();
  const rent = await withRetries('getMinimumBalanceForRentExemption(mint)', () =>
    conn.getMinimumBalanceForRentExemption(MINT_SIZE),
  );
  const ixs = [
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: mintKp.publicKey,
      lamports: rent,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(mintKp.publicKey, TOKEN_DECIMALS, payer.publicKey, null),
  ];
  await sendTx(conn, ixs, payer, [mintKp], `createMint(${label})`);
  return mintKp.publicKey;
}

/** Mint `amount` raw units to owner's ATA (creates the ATA idempotently). Authority = payer. */
export async function mintTo(
  conn: Connection,
  payer: Keypair,
  mint: PublicKey,
  owner: PublicKey,
  amount: bigint,
  label: string,
): Promise<string> {
  const ixs = [
    ensureAtaIx(payer.publicKey, owner, mint),
    createMintToInstruction(mint, ata(owner, mint), payer.publicKey, amount),
  ];
  return sendTx(conn, ixs, payer, [], `mintTo(${label})`);
}

/** Raw token balance of owner's ATA (0n if the ATA doesn't exist). */
export async function tokenBalance(conn: Connection, owner: PublicKey, mint: PublicKey): Promise<bigint> {
  const acc = await getAccountInfoRetry(conn, ata(owner, mint));
  if (acc === null) return 0n;
  // SPL token account layout: mint(32) owner(32) amount(u64 LE at offset 64)
  return Buffer.from(acc.data).readBigUInt64LE(64);
}

export function tokenTransferIx(from: PublicKey, to: PublicKey, mint: PublicKey, amount: bigint): TransactionInstruction {
  return createTransferInstruction(ata(from, mint), ata(to, mint), from, amount);
}

export function solTransferIx(from: PublicKey, to: PublicKey, lamports: bigint): TransactionInstruction {
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
}

// ---------------------------------------------------------------------------
// test_amm instruction builders — account orders EXACTLY per INTERFACES.md §3
// ---------------------------------------------------------------------------

function meta(pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta {
  return { pubkey, isSigner, isWritable };
}

/** init_pool(sol_amount, token_amount)
 *  accounts: payer(s,mut), mint, pool(mut), pool_ata(mut), payer_ata(mut),
 *            token_program, associated_token_program, system_program */
export function initPoolIx(payer: PublicKey, mint: PublicKey, solAmount: bigint, tokenAmount: bigint): TransactionInstruction {
  const pool = poolPda(mint);
  return buildAnchorIx(
    TEST_AMM_PROGRAM_ID,
    'init_pool',
    new BorshWriter().u64(solAmount).u64(tokenAmount),
    [
      meta(payer, true, true),
      meta(mint, false, false),
      meta(pool, false, true),
      meta(ata(pool, mint), false, true),
      meta(ata(payer, mint), false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
  );
}

/** swap(sol_to_token, amount_in, min_out)
 *  accounts: user(s,mut), mint, pool(mut), pool_ata(mut), user_ata(mut),
 *            token_program, system_program */
export function swapIx(
  user: PublicKey,
  mint: PublicKey,
  solToToken: boolean,
  amountIn: bigint,
  minOut: bigint,
): TransactionInstruction {
  const pool = poolPda(mint);
  return buildAnchorIx(
    TEST_AMM_PROGRAM_ID,
    'swap',
    new BorshWriter().bool(solToToken).u64(amountIn).u64(minOut),
    [
      meta(user, true, true),
      meta(mint, false, false),
      meta(pool, false, true),
      meta(ata(pool, mint), false, true),
      meta(ata(user, mint), false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
  );
}

/** add_liquidity / remove_liquidity(sol_amount, token_amount)
 *  accounts: same as init_pool minus init (INTERFACES.md §3). */
function liquidityIx(name: 'add_liquidity' | 'remove_liquidity', payer: PublicKey, mint: PublicKey, solAmount: bigint, tokenAmount: bigint): TransactionInstruction {
  const pool = poolPda(mint);
  return buildAnchorIx(
    TEST_AMM_PROGRAM_ID,
    name,
    new BorshWriter().u64(solAmount).u64(tokenAmount),
    [
      meta(payer, true, true),
      meta(mint, false, false),
      meta(pool, false, true),
      meta(ata(pool, mint), false, true),
      meta(ata(payer, mint), false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(ASSOCIATED_TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
  );
}

export function addLiquidityIx(payer: PublicKey, mint: PublicKey, solAmount: bigint, tokenAmount: bigint): TransactionInstruction {
  return liquidityIx('add_liquidity', payer, mint, solAmount, tokenAmount);
}

export function removeLiquidityIx(payer: PublicKey, mint: PublicKey, solAmount: bigint, tokenAmount: bigint): TransactionInstruction {
  return liquidityIx('remove_liquidity', payer, mint, solAmount, tokenAmount);
}

// ---------------------------------------------------------------------------
// rexfun_vault admin instruction builders
//
// !! ACCOUNT ORDER CONTRACT EXTENSION — INTERFACES.md §2 pins names + args +
// !! the execute_copy account order, but does NOT pin account orders for the
// !! admin/init instructions. services/api/src/anchorIx.ts pins the OWNER-ix
// !! orders the same way (canonical orders the M1 program MUST adopt, or the
// !! builders update in lockstep). The admin orders below follow the identical
// !! convention (signer first, then PDAs, system_program last) and MUST match
// !! programs/rexfun_vault/src/lib.rs:
// !!   init_config:       payer(s,mut), config(init ["config"], mut), system_program
// !!   register_strategy: admin(s,mut), config, strategy(init ["strategy",id], mut), system_program
// !!   register_executor: admin(s), config(mut)
// ---------------------------------------------------------------------------

export function initConfigIx(payer: PublicKey, admin: PublicKey, feeCollector: PublicKey, rexMint: PublicKey): TransactionInstruction {
  return buildAnchorIx(
    REXFUN_VAULT_PROGRAM_ID,
    'init_config',
    new BorshWriter().pubkey(admin).pubkey(feeCollector).pubkey(rexMint),
    [
      meta(payer, true, true),
      meta(configPda(), false, true),
      meta(SystemProgram.programId, false, false),
    ],
  );
}

export function registerStrategyIx(
  admin: PublicKey,
  id: number,
  leader: PublicKey,
  name: string,
  riskBand: number,
  maxAum: bigint,
): TransactionInstruction {
  return buildAnchorIx(
    REXFUN_VAULT_PROGRAM_ID,
    'register_strategy',
    new BorshWriter().u16(id).pubkey(leader).fixedUtf8(name, 32).u8(riskBand).u64(maxAum),
    [
      meta(admin, true, true),
      meta(configPda(), false, false),
      meta(strategyPda(id), false, true),
      meta(SystemProgram.programId, false, false),
    ],
  );
}

export function registerExecutorIx(admin: PublicKey, executor: PublicKey): TransactionInstruction {
  return buildAnchorIx(
    REXFUN_VAULT_PROGRAM_ID,
    'register_executor',
    new BorshWriter().pubkey(executor),
    [
      meta(admin, true, false),
      meta(configPda(), false, true),
    ],
  );
}

// ---------------------------------------------------------------------------
// Account parsers (layouts per INTERFACES.md §1/§3, Anchor: 8-byte disc first)
// ---------------------------------------------------------------------------

export interface ConfigAccount {
  admin: PublicKey;
  feeCollector: PublicKey;
  rexMint: PublicKey;
  paused: boolean;
  executors: PublicKey[]; // 4 slots; default() = empty slot
}

export function parseConfig(data: Uint8Array): ConfigAccount {
  const b = Buffer.from(data);
  const pk = (off: number): PublicKey => new PublicKey(b.subarray(off, off + 32));
  const executors: PublicKey[] = [];
  for (let i = 0; i < 4; i++) executors.push(pk(105 + i * 32));
  return { admin: pk(8), feeCollector: pk(40), rexMint: pk(72), paused: b.readUInt8(104) !== 0, executors };
}

export interface PoolAccount {
  mint: PublicKey;
  bump: number;
  solReserve: bigint;
  tokenReserve: bigint;
}

export function parsePool(data: Uint8Array): PoolAccount {
  const b = Buffer.from(data);
  return {
    mint: new PublicKey(b.subarray(8, 40)),
    bump: b.readUInt8(40),
    solReserve: b.readBigUInt64LE(41),
    tokenReserve: b.readBigUInt64LE(49),
  };
}

export async function fetchPool(conn: Connection, mint: PublicKey): Promise<PoolAccount | null> {
  const acc = await getAccountInfoRetry(conn, poolPda(mint));
  return acc === null ? null : parsePool(acc.data);
}

/** Constant-product quote: out = floor(reserveOut × in / (reserveIn + in)). */
export function ammQuote(pool: PoolAccount, solToToken: boolean, amountIn: bigint): bigint {
  const [reserveIn, reserveOut] = solToToken
    ? [pool.solReserve, pool.tokenReserve]
    : [pool.tokenReserve, pool.solReserve];
  if (reserveIn + amountIn === 0n) return 0n;
  return (reserveOut * amountIn) / (reserveIn + amountIn);
}

// ---------------------------------------------------------------------------
// strategies.json (shape frozen — INTERFACES.md §4)
// ---------------------------------------------------------------------------

export interface StrategyEntry {
  sid: number;
  leader: string;
  name: string;
  /** HL leader id this strategy mirrors on the Home tab (.keys/leaders.json) */
  leaderId?: number;
  riskBand: number;
  keyfile: string;
}

export interface MintEntry {
  mint: string;
  symbol: string;
  pool: string;
}

export interface StrategiesJson {
  rexMint: string;
  strategies: StrategyEntry[];
  mints: MintEntry[];
}

export function readStrategiesJson(): StrategiesJson | null {
  if (!existsSync(STRATEGIES_JSON_PATH)) return null;
  const raw: unknown = JSON.parse(readFileSync(STRATEGIES_JSON_PATH, 'utf8'));
  const o = raw as Partial<StrategiesJson>;
  return {
    rexMint: typeof o.rexMint === 'string' ? o.rexMint : '',
    strategies: Array.isArray(o.strategies) ? (o.strategies as StrategyEntry[]) : [],
    mints: Array.isArray(o.mints) ? (o.mints as MintEntry[]) : [],
  };
}

export function writeStrategiesJson(s: StrategiesJson): void {
  mkdirSync(KEYS_DIR, { recursive: true });
  writeFileSync(STRATEGIES_JSON_PATH, `${JSON.stringify(s, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Synthetic-token price convention: 1 token = 0.001 SOL (1000 tokens / SOL).
// Both sides are 9 decimals, so raw token units = lamports × 1000.
// ---------------------------------------------------------------------------

export const TOKENS_PER_SOL = 1000n;

export function proportionalTokens(solLamports: bigint): bigint {
  return solLamports * TOKENS_PER_SOL;
}

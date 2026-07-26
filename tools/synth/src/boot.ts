/**
 * boot.ts — `pnpm boot`: zero-input devnet bootstrap (PRD §10.2, M0).
 *
 * IDEMPOTENT: every step checks current chain/file state first and skips if
 * already done, so it is safe to re-run after any partial failure.
 *
 * Steps:
 *   1. keypairs (.keys/) + funding from ops_dev (waits for external airdrops)
 *   2. deploy rexfun_vault + test_amm if not already deployed
 *   3. init_config + REXdev mint + REXdev/SOL pool
 *   4. 6 synth tokens + pools + leader inventory + register_strategy ×3
 *      + register_executor
 *   5. .keys/strategies.json + .env.local + apps/web/.env.local
 *   6. print pubkey table + remaining human steps, exit 0
 *
 * Boot does NOT spawn daemons (orchestrator runs leader/engine/api/web);
 * see run-all.ts for a convenience runner.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey, type TransactionInstruction } from '@solana/web3.js';
import {
  REXFUN_VAULT_PROGRAM_ID,
  TEST_AMM_PROGRAM_ID,
  LAMPORTS_PER_SOL,
  configPda,
  strategyPda,
  poolPda,
} from '@rexfun/shared';
import {
  KEY_FILES,
  REPO_ROOT,
  ROOT_ENV_PATH,
  WEB_ENV_PATH,
  type MintEntry,
  type StrategiesJson,
  type SynthEnv,
  accountExists,
  createMint,
  ensureAtaIx,
  getAccountInfoRetry,
  getBalanceLamports,
  getConnection,
  initConfigIx,
  initPoolIx,
  lamportsToSolStr,
  loadEnv,
  loadKeypair,
  loadOrCreateKeypair,
  mintTo,
  parseConfig,
  proportionalTokens,
  readStrategiesJson,
  registerExecutorIx,
  registerStrategyIx,
  sendTx,
  sleep,
  solToLamports,
  solTransferIx,
  tokenBalance,
  withRetries,
  writeStrategiesJson,
} from './lib.js';

// ---------------------------------------------------------------------------
// Static plan
// ---------------------------------------------------------------------------

interface StrategyPlan {
  sid: number;
  name: string;
  riskBand: number;
  /** typical position fraction per PRD §2.1 bands (Low 10%, Med 25%, High 50%) */
  positionFraction: number;
  keyfile: string;
}

const STRATEGY_PLAN: StrategyPlan[] = [
  { sid: 1, name: 'Momentum', riskBand: 0, positionFraction: 0.1, keyfile: KEY_FILES.strategy1 },
  { sid: 2, name: 'Breakout', riskBand: 1, positionFraction: 0.25, keyfile: KEY_FILES.strategy2 },
  { sid: 3, name: 'Degen', riskBand: 2, positionFraction: 0.5, keyfile: KEY_FILES.strategy3 },
];

/** 6 synth pools, base depths 0.5–2 SOL, scaled by POOL_DEPTH_SOL/2 (PRD §10.2.4),
 *  each floored above MIN_POOL_SOL (see synthDepthLamports). */
const SYNTH_BASE_DEPTHS_SOL = [0.5, 0.8, 1.0, 1.25, 1.6, 2.0];
const SYNTH_SYMBOLS = ['SYN1', 'SYN2', 'SYN3', 'SYN4', 'SYN5', 'SYN6'];

interface ProgramPlan {
  name: string;
  programId: PublicKey;
  soPath: string;
  keypairPath: string;
}

const PROGRAMS: ProgramPlan[] = [
  {
    name: 'rexfun_vault',
    programId: REXFUN_VAULT_PROGRAM_ID,
    soPath: path.join(REPO_ROOT, 'target', 'deploy', 'rexfun_vault.so'),
    keypairPath: path.join(REPO_ROOT, 'target', 'deploy', 'rexfun_vault-keypair.json'),
  },
  {
    name: 'test_amm',
    programId: TEST_AMM_PROGRAM_ID,
    soPath: path.join(REPO_ROOT, 'target', 'deploy', 'test_amm.so'),
    keypairPath: path.join(REPO_ROOT, 'target', 'deploy', 'test_amm-keypair.json'),
  },
];

function synthDepthLamports(env: SynthEnv, i: number): bigint {
  const base = SYNTH_BASE_DEPTHS_SOL[i];
  if (base === undefined) throw new Error(`no base depth for synth index ${i}`);
  const scaled = solToLamports(base * (env.poolDepthSol / 2));
  // Never seed a pool below the engine's devnet blocklist floor (MIN_POOL_SOL,
  // INTERFACES.md §4) — floor at 1.2× so leader sells can't blocklist it either.
  const floor = solToLamports(env.minPoolSol * 1.2);
  return scaled > floor ? scaled : floor;
}

// ---------------------------------------------------------------------------
// Step 1 — keypairs + funding
// ---------------------------------------------------------------------------

interface Wallets {
  ops: Keypair;
  collector: Keypair;
  executor: Keypair;
  referrer: Keypair;
  strategies: Keypair[]; // index 0..2 → sid 1..3
}

function ensureKeypairs(): Wallets {
  const opsPath = path.join(REPO_ROOT, KEY_FILES.ops);
  if (!existsSync(opsPath)) {
    console.error(`FATAL: ${KEY_FILES.ops} missing — it is the funder and must exist (external airdrop loop tops it up).`);
    process.exit(1);
  }
  return {
    ops: loadKeypair(KEY_FILES.ops),
    collector: loadOrCreateKeypair(KEY_FILES.collector),
    executor: loadOrCreateKeypair(KEY_FILES.executor),
    referrer: loadOrCreateKeypair(KEY_FILES.referrer),
    strategies: [
      loadOrCreateKeypair(KEY_FILES.strategy1),
      loadOrCreateKeypair(KEY_FILES.strategy2),
      loadOrCreateKeypair(KEY_FILES.strategy3),
    ],
  };
}

interface FundingTarget {
  label: string;
  kp: Keypair;
  target: bigint;
}

function fundingTargets(env: SynthEnv, w: Wallets): FundingTarget[] {
  const strategyTarget = solToLamports(env.strategySol);
  return [
    { label: 'executor_dev', kp: w.executor, target: solToLamports(0.3) },
    { label: 'collector_dev', kp: w.collector, target: solToLamports(0.05) },
    { label: 'referrer_dev', kp: w.referrer, target: solToLamports(0.05) },
    ...w.strategies.map((kp, i) => ({ label: `strategy_dev_${i + 1}`, kp, target: strategyTarget })),
  ];
}

/** Rough NET rent for a program deploy: programdata ≈ .so size × ~6960 lamports/byte
 *  + write-tx fees. Deliberately un-padded — the deploy buffer account rent is
 *  refunded on success, and over-estimating here would make the hard funding gate
 *  spuriously block a ~10 SOL ops_dev (budget reality). If a deploy still fails
 *  on funds, boot is idempotent: top up and re-run. */
function estimateDeployCost(soPath: string): bigint {
  const size = existsSync(soPath) ? statSync(soPath).size : 350_000;
  return BigInt(size) * 6960n + 20_000_000n;
}

/** Lamports ops must hold to complete boot (deploys + pools + wallet top-ups + misc).
 *  Does NOT include the Phantom buffer — that is enforced softly in fundKeys. */
async function computeOpsNeeded(conn: Connection, env: SynthEnv, shortfalls: bigint): Promise<bigint> {
  let needed = shortfalls;
  for (const p of PROGRAMS) {
    const info = await getAccountInfoRetry(conn, p.programId);
    if (info === null || !info.executable) needed += estimateDeployCost(p.soPath);
  }
  // pools funded from ops
  const sj = readStrategiesJson();
  const rexMint = sj !== null && sj.rexMint !== '' ? new PublicKey(sj.rexMint) : null;
  if (rexMint === null || !(await accountExists(conn, poolPda(rexMint)))) {
    needed += solToLamports(env.poolDepthSol);
  }
  for (let i = 0; i < 6; i++) {
    const entry = sj?.mints[i];
    const mint = entry !== undefined ? new PublicKey(entry.mint) : null;
    if (mint === null || !(await accountExists(conn, poolPda(mint)))) {
      needed += synthDepthLamports(env, i);
    }
  }
  // mints, ATAs, config rent, tx fees
  needed += solToLamports(0.3);
  return needed;
}

async function fundKeys(conn: Connection, env: SynthEnv, w: Wallets): Promise<void> {
  console.log('\n=== step 1: keypairs + funding ===');
  const targets = fundingTargets(env, w);
  const shortfall = async (): Promise<{ total: bigint; per: Map<string, bigint> }> => {
    const per = new Map<string, bigint>();
    let total = 0n;
    for (const t of targets) {
      const bal = await getBalanceLamports(conn, t.kp.publicKey);
      if (bal < t.target) {
        per.set(t.label, t.target - bal);
        total += t.target - bal;
      }
    }
    return { total, per };
  };

  const { total, per } = await shortfall();
  if (total === 0n) {
    console.log('[fund] all wallets already at target balances — skipping');
  }
  // Budget reality: ops_dev holds ~10 devnet SOL total. `required` is what boot
  // actually spends; `buffer` (OPS_BUFFER_SOL, default 1) is kept aside so the
  // human tester can fund Phantom from ops afterwards. required is a HARD gate
  // (30 min wait), the buffer a SOFT gate (3 min, then proceed with a warning).
  const required = await computeOpsNeeded(conn, env, total);
  const buffer = solToLamports(env.opsBufferSol);
  let opsBal = await getBalanceLamports(conn, w.ops.publicKey);
  console.log(
    `[fund] ops balance ${lamportsToSolStr(opsBal)} SOL; estimated spend ${lamportsToSolStr(required)} SOL ` +
      `+ ${lamportsToSolStr(buffer)} SOL Phantom buffer`,
  );

  const hardDeadline = Date.now() + 30 * 60 * 1000; // required shortfall: wait up to 30 min
  const softDeadline = Date.now() + 3 * 60 * 1000; // buffer-only shortfall: wait up to 3 min
  while (opsBal < required + buffer) {
    if (opsBal >= required && Date.now() > softDeadline) {
      console.warn(
        `[fund] WARNING: proceeding with ops at ${lamportsToSolStr(opsBal)} SOL — boot needs are covered ` +
          `but ops may finish below the ${lamportsToSolStr(buffer)} SOL Phantom buffer.`,
      );
      break;
    }
    console.log(
      `[fund] ops below target — have ${lamportsToSolStr(opsBal)}, want ~${lamportsToSolStr(required + buffer)} ` +
        `(hard minimum ${lamportsToSolStr(required)}). Waiting for external airdrop loop; also requesting airdrops myself…`,
    );
    // best-effort self airdrops (devnet caps apply; failures ignored)
    const airdropTargets = [w.ops, ...targets.filter((t) => (per.get(t.label) ?? 0n) > 0n).map((t) => t.kp)];
    for (const kp of airdropTargets) {
      try {
        await withRetries(`requestAirdrop(${kp.publicKey.toBase58().slice(0, 6)})`, () =>
          conn.requestAirdrop(kp.publicKey, Number(LAMPORTS_PER_SOL)), 1);
      } catch {
        /* airdrop faucet dry — expected, ignore */
      }
    }
    if (opsBal < required && Date.now() > hardDeadline) {
      console.error(`FATAL: ops still missing ${lamportsToSolStr(required - opsBal)} SOL after 30 min — top up ${w.ops.publicKey.toBase58()} and re-run pnpm boot (idempotent).`);
      process.exit(1);
    }
    await sleep(30_000);
    opsBal = await getBalanceLamports(conn, w.ops.publicKey);
  }

  // top-up transfers (single tx)
  const { per: perNow } = await shortfall();
  const ixs: TransactionInstruction[] = [];
  for (const t of targets) {
    const need = perNow.get(t.label);
    if (need !== undefined && need > 0n) {
      ixs.push(solTransferIx(w.ops.publicKey, t.kp.publicKey, need));
      console.log(`[fund] ops → ${t.label}: ${lamportsToSolStr(need)} SOL`);
    }
  }
  if (ixs.length > 0) {
    const sig = await sendTx(conn, ixs, w.ops, [], 'fund-wallets');
    console.log(`[fund] funded ${ixs.length} wallet(s), sig=${sig}`);
  }
}

// ---------------------------------------------------------------------------
// Step 2 — deploy programs if missing
// ---------------------------------------------------------------------------

async function deployPrograms(conn: Connection, w: Wallets): Promise<void> {
  console.log('\n=== step 2: program deploys ===');
  for (const p of PROGRAMS) {
    // sanity: declared program id must match the keypair on disk
    if (existsSync(p.keypairPath)) {
      const declared = loadKeypair(p.keypairPath).publicKey;
      if (!declared.equals(p.programId)) {
        console.error(
          `FATAL: ${p.keypairPath} pubkey ${declared.toBase58()} != frozen program id ${p.programId.toBase58()} (INTERFACES.md). Never regenerate program keypairs.`,
        );
        process.exit(1);
      }
    }
    const info = await getAccountInfoRetry(conn, p.programId);
    if (info !== null && info.executable) {
      console.log(`[deploy] ${p.name} already deployed at ${p.programId.toBase58()} — skipping`);
      continue;
    }
    if (!existsSync(p.soPath)) {
      console.error(`FATAL: ${p.soPath} missing — orchestrator must run 'anchor build' first (build discipline §9).`);
      process.exit(1);
    }
    const before = await getBalanceLamports(conn, w.ops.publicKey);
    console.log(`[deploy] deploying ${p.name} (${statSync(p.soPath).size} bytes); ops balance before: ${lamportsToSolStr(before)} SOL`);
    execFileSync(
      'solana',
      [
        'program',
        'deploy',
        p.soPath,
        '--program-id',
        p.keypairPath,
        '-k',
        path.join(REPO_ROOT, KEY_FILES.ops),
        '-u',
        'devnet',
      ],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    const after = await getBalanceLamports(conn, w.ops.publicKey);
    console.log(`[deploy] ${p.name} deployed; ops balance after: ${lamportsToSolStr(after)} SOL (cost ${lamportsToSolStr(before - after)} SOL)`);
  }
}

// ---------------------------------------------------------------------------
// Step 3 — config + REXdev mint + REXdev/SOL pool
// ---------------------------------------------------------------------------

async function ensureRexAndConfig(conn: Connection, env: SynthEnv, w: Wallets, sj: StrategiesJson): Promise<PublicKey> {
  console.log('\n=== step 3: config + REXdev ===');
  const cfgInfo = await getAccountInfoRetry(conn, configPda());

  let rexMint: PublicKey;
  if (cfgInfo !== null) {
    // config is authoritative once it exists
    rexMint = parseConfig(cfgInfo.data).rexMint;
    console.log(`[config] already initialized; rex_mint=${rexMint.toBase58()} — skipping init_config`);
  } else {
    if (sj.rexMint !== '' && (await accountExists(conn, new PublicKey(sj.rexMint)))) {
      rexMint = new PublicKey(sj.rexMint);
      console.log(`[rex] reusing REXdev mint from strategies.json: ${rexMint.toBase58()}`);
    } else {
      rexMint = await createMint(conn, w.ops, 'REXdev');
      console.log(`[rex] created REXdev mint ${rexMint.toBase58()}`);
    }
    sj.rexMint = rexMint.toBase58();
    writeStrategiesJson(sj); // persist immediately (idempotency across partial failure)

    const sig = await sendTx(
      conn,
      [initConfigIx(w.ops.publicKey, w.ops.publicKey, w.collector.publicKey, rexMint)],
      w.ops,
      [],
      'init_config',
    );
    console.log(`[config] init_config(admin=ops, fee_collector=collector_dev, rex_mint=REXdev) sig=${sig}`);
  }
  sj.rexMint = rexMint.toBase58();

  // REX supply to ops ATA (pool depth ×10 so ops can seed + convert)
  const rexPoolSol = solToLamports(env.poolDepthSol);
  const rexPoolTokens = proportionalTokens(rexPoolSol);
  const opsRexBal = await tokenBalance(conn, w.ops.publicKey, rexMint);
  const poolExists = await accountExists(conn, poolPda(rexMint));
  if (!poolExists && opsRexBal < rexPoolTokens) {
    await mintTo(conn, w.ops, rexMint, w.ops.publicKey, rexPoolTokens * 10n, 'REXdev→ops');
    console.log(`[rex] minted ${(rexPoolTokens * 10n).toString()} raw REXdev to ops ATA`);
  }

  if (poolExists) {
    console.log('[rex] REXdev/SOL pool already exists — skipping');
  } else {
    const sig = await sendTx(
      conn,
      [ensureAtaIx(w.ops.publicKey, w.ops.publicKey, rexMint), initPoolIx(w.ops.publicKey, rexMint, rexPoolSol, rexPoolTokens)],
      w.ops,
      [],
      'init_pool(REXdev)',
    );
    console.log(`[rex] REXdev/SOL pool: ${lamportsToSolStr(rexPoolSol)} SOL : ${rexPoolTokens} tokens, sig=${sig}`);
  }
  return rexMint;
}

// ---------------------------------------------------------------------------
// Step 4 — synth tokens, pools, inventory, strategies, executor
// ---------------------------------------------------------------------------

async function ensureSynthTokens(conn: Connection, env: SynthEnv, w: Wallets, sj: StrategiesJson): Promise<void> {
  console.log('\n=== step 4a: synth tokens + pools ===');
  for (let i = 0; i < 6; i++) {
    const symbol = SYNTH_SYMBOLS[i];
    if (symbol === undefined) throw new Error('unreachable');
    let entry: MintEntry | undefined = sj.mints[i];
    let mint: PublicKey;
    if (entry !== undefined && (await accountExists(conn, new PublicKey(entry.mint)))) {
      mint = new PublicKey(entry.mint);
      console.log(`[synth] ${symbol} mint exists: ${mint.toBase58()}`);
    } else {
      mint = await createMint(conn, w.ops, symbol);
      console.log(`[synth] created ${symbol} mint ${mint.toBase58()}`);
    }
    entry = { mint: mint.toBase58(), symbol, pool: poolPda(mint).toBase58() };
    sj.mints[i] = entry;
    writeStrategiesJson(sj);

    const depthSol = synthDepthLamports(env, i);
    const depthTokens = proportionalTokens(depthSol);
    if (await accountExists(conn, poolPda(mint))) {
      console.log(`[synth] ${symbol} pool exists — skipping`);
    } else {
      const opsBal = await tokenBalance(conn, w.ops.publicKey, mint);
      if (opsBal < depthTokens) {
        await mintTo(conn, w.ops, mint, w.ops.publicKey, depthTokens * 4n, `${symbol}→ops`);
      }
      const sig = await sendTx(
        conn,
        [ensureAtaIx(w.ops.publicKey, w.ops.publicKey, mint), initPoolIx(w.ops.publicKey, mint, depthSol, depthTokens)],
        w.ops,
        [],
        `init_pool(${symbol})`,
      );
      console.log(`[synth] ${symbol} pool: ${lamportsToSolStr(depthSol)} SOL : ${depthTokens} tokens, sig=${sig}`);
    }

    // leader inventory: each leader holds depth/4 of every synth token so it can sell
    const inventoryTarget = depthTokens / 4n;
    for (let s = 0; s < w.strategies.length; s++) {
      const leader = w.strategies[s];
      if (leader === undefined) throw new Error('unreachable');
      const bal = await tokenBalance(conn, leader.publicKey, mint);
      if (bal >= inventoryTarget / 10n) continue; // has (or had) inventory — don't re-top idempotently
      await mintTo(conn, w.ops, mint, leader.publicKey, inventoryTarget, `${symbol}→strategy_dev_${s + 1}`);
      console.log(`[synth] minted ${inventoryTarget} raw ${symbol} to strategy_dev_${s + 1}`);
    }
  }
}

function medianDepthLamports(env: SynthEnv): bigint {
  const depths = SYNTH_BASE_DEPTHS_SOL.map((_, i) => synthDepthLamports(env, i)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = depths.length / 2;
  const lo = depths[mid - 1];
  const hi = depths[mid];
  if (lo === undefined || hi === undefined) throw new Error('unreachable');
  return (lo + hi) / 2n;
}

async function ensureStrategiesAndExecutor(conn: Connection, env: SynthEnv, w: Wallets, sj: StrategiesJson): Promise<void> {
  console.log('\n=== step 4b: register strategies + executor ===');
  // PRD §2.5: max_aum = 0.25 × median_pool_liquidity ÷ typical_position_fraction
  const median = medianDepthLamports(env);
  sj.strategies = [];
  for (const plan of STRATEGY_PLAN) {
    const leader = w.strategies[plan.sid - 1];
    if (leader === undefined) throw new Error('unreachable');
    // 0.25/fraction as an exact rational (fraction ∈ {0.10, 0.25, 0.50})
    const fracBps = BigInt(Math.round(plan.positionFraction * 10_000));
    const maxAum = (median * 2500n) / fracBps;
    if (await accountExists(conn, strategyPda(plan.sid))) {
      console.log(`[strategy] sid=${plan.sid} (${plan.name}) already registered — skipping`);
    } else {
      const sig = await sendTx(
        conn,
        [registerStrategyIx(w.ops.publicKey, plan.sid, leader.publicKey, plan.name, plan.riskBand, maxAum)],
        w.ops,
        [],
        `register_strategy(${plan.name})`,
      );
      console.log(`[strategy] registered sid=${plan.sid} ${plan.name} band=${plan.riskBand} max_aum=${lamportsToSolStr(maxAum)} SOL leader=${leader.publicKey.toBase58()} sig=${sig}`);
    }
    sj.strategies.push({
      sid: plan.sid,
      leader: leader.publicKey.toBase58(),
      name: plan.name,
      riskBand: plan.riskBand,
      keyfile: plan.keyfile,
    });
  }
  writeStrategiesJson(sj);

  const cfgInfo = await getAccountInfoRetry(conn, configPda());
  if (cfgInfo === null) throw new Error('config vanished — re-run boot');
  const cfg = parseConfig(cfgInfo.data);
  const registered = cfg.executors.some((e) => e.equals(w.executor.publicKey));
  if (registered) {
    console.log('[executor] executor_dev already registered — skipping');
  } else {
    const sig = await sendTx(conn, [registerExecutorIx(w.ops.publicKey, w.executor.publicKey)], w.ops, [], 'register_executor');
    console.log(`[executor] registered ${w.executor.publicKey.toBase58()} sig=${sig}`);
  }
}

// ---------------------------------------------------------------------------
// Step 5 — env files (EXACT shapes per INTERFACES.md §4)
// ---------------------------------------------------------------------------

function writeEnvFiles(env: SynthEnv, w: Wallets, rexMint: PublicKey): void {
  console.log('\n=== step 5: env files ===');
  const rootEnv = [
    `NETWORK=devnet`,
    `RPC_HTTP_URL=${env.rpcHttpUrl}`,
    `RPC_WS_URL=${env.rpcWsUrl}`,
    `PROGRAM_ID=${REXFUN_VAULT_PROGRAM_ID.toBase58()}`,
    `TEST_AMM_ID=${TEST_AMM_PROGRAM_ID.toBase58()}`,
    `REX_MINT=${rexMint.toBase58()}`,
    `FEE_COLLECTOR_PUBKEY=${w.collector.publicKey.toBase58()}`,
    `EXECUTOR_KEY=.keys/executor_dev.json`,
    `DB_PATH=data/rex.db`,
    `API_PORT=4100`,
    `COPY_CAP_USD=750`,
    `PERF_BPS=2000`,
    `REFERRAL_BPS=500`,
    `POOL_DEPTH_SOL=${env.poolDepthSol}`,
    `MIN_POOL_SOL=${env.minPoolSol}`,
    `SOL_PRICE_USD=${env.solPriceUsd}`,
    '',
  ].join('\n');
  writeFileSync(ROOT_ENV_PATH, rootEnv);
  console.log(`[env] wrote ${ROOT_ENV_PATH}`);

  mkdirSync(path.dirname(WEB_ENV_PATH), { recursive: true });
  const webEnv = [
    `NEXT_PUBLIC_API_URL=http://localhost:4100`,
    `NEXT_PUBLIC_WS_URL=ws://localhost:4100`,
    `NEXT_PUBLIC_RPC_HTTP_URL=${env.rpcHttpUrl}`,
    `NEXT_PUBLIC_PROGRAM_ID=${REXFUN_VAULT_PROGRAM_ID.toBase58()}`,
    `NEXT_PUBLIC_NETWORK=devnet`,
    '',
  ].join('\n');
  writeFileSync(WEB_ENV_PATH, webEnv);
  console.log(`[env] wrote ${WEB_ENV_PATH}`);
}

// ---------------------------------------------------------------------------
// Step 6 — summary
// ---------------------------------------------------------------------------

function printSummary(w: Wallets, rexMint: PublicKey, sj: StrategiesJson, opsBalance: bigint): void {
  const rows: Array<[string, string]> = [
    ['rexfun_vault program', REXFUN_VAULT_PROGRAM_ID.toBase58()],
    ['test_amm program', TEST_AMM_PROGRAM_ID.toBase58()],
    ['config PDA', configPda().toBase58()],
    ['ops_dev (admin/funder)', w.ops.publicKey.toBase58()],
    ['collector_dev (fees)', w.collector.publicKey.toBase58()],
    ['executor_dev', w.executor.publicKey.toBase58()],
    ['referrer_dev', w.referrer.publicKey.toBase58()],
    ['REXdev mint', rexMint.toBase58()],
    ['REXdev pool', poolPda(rexMint).toBase58()],
  ];
  for (const s of sj.strategies) {
    rows.push([`strategy ${s.sid} ${s.name} (band ${s.riskBand}) leader`, s.leader]);
    rows.push([`strategy ${s.sid} PDA`, strategyPda(s.sid).toBase58()]);
  }
  for (const m of sj.mints) {
    rows.push([`${m.symbol} mint`, m.mint]);
    rows.push([`${m.symbol} pool`, m.pool]);
  }
  const width = Math.max(...rows.map(([k]) => k.length));
  console.log('\n=== devnet bootstrap complete ===');
  for (const [k, v] of rows) console.log(`  ${k.padEnd(width)}  ${v}`);
  console.log(`\n  ops_dev remaining balance: ${lamportsToSolStr(opsBalance)} SOL (buffer kept for the human tester)`);
  console.log('\nRemaining human steps:');
  console.log('  1. Orchestrator: start daemons — pnpm leader · engine · api · web');
  console.log('     (or all at once: pnpm -C tools/synth run-all)');
  console.log('  2. You: open http://localhost:3000 and connect Phantom set to DEVNET, sign.');
  console.log('  3. If your Phantom devnet wallet is empty, fund it from ops_dev:');
  console.log(`     solana transfer <PHANTOM_PUBKEY> 1 -k ${KEY_FILES.ops} -u devnet --allow-unfunded-recipient`);
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const env = loadEnv();
  if (env.network !== 'devnet') {
    console.error(`FATAL: boot is devnet-only (NETWORK=${env.network}). Mainnet is out of scope until M6.`);
    process.exit(1);
  }
  const conn = getConnection();
  const w = ensureKeypairs();
  const sj: StrategiesJson = readStrategiesJson() ?? { rexMint: '', strategies: [], mints: [] };

  await fundKeys(conn, env, w);
  await deployPrograms(conn, w);
  const rexMint = await ensureRexAndConfig(conn, env, w, sj);
  await ensureSynthTokens(conn, env, w, sj);
  await ensureStrategiesAndExecutor(conn, env, w, sj);
  writeStrategiesJson(sj);
  writeEnvFiles(env, w, rexMint);
  const opsBalance = await getBalanceLamports(conn, w.ops.publicKey);
  printSummary(w, rexMint, sj, opsBalance);
  process.exit(0);
}

main().catch((e: unknown) => {
  console.error('boot failed:', e instanceof Error ? e.stack ?? e.message : String(e));
  console.error('boot is idempotent — fix the cause and re-run `pnpm boot`.');
  process.exit(1);
});

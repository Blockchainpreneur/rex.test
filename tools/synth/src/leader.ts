/**
 * leader.ts — synthetic leader loop (PRD §10.2.5, engine test fodder).
 *
 * For each strategy in .keys/strategies.json, at randomized intervals
 * (LEADER_INTERVAL_S default 20 s, jitter ±50%) perform a weighted action:
 *   55% BUY  — spend 5–15% of leader SOL on a random SYN pool (test_amm swap)
 *   30% SELL — sell 25–100% of a held token; sometimes 100% (≥98% triggers
 *              the engine's full-exit mirror)
 *   15% TRAP — must NOT look like a trade (engine §4.2 balance-diff must
 *              discard): SOL transfer to another own wallet · token transfer
 *              between own wallets' ATAs · airdrop request · small
 *              add_liquidity+remove_liquidity (>2 balance changes)
 *
 * One log line per action: ts, leader, kind, mint, amounts, sig.
 * Runs forever; clean SIGINT/SIGTERM shutdown.
 */
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { LAMPORTS_PER_SOL } from '@rexfun/shared';
import {
  type StrategiesJson,
  addLiquidityIx,
  ammQuote,
  ensureAtaIx,
  fetchPool,
  getBalanceLamports,
  getConnection,
  lamportsToSolStr,
  loadEnv,
  loadKeypair,
  proportionalTokens,
  readStrategiesJson,
  removeLiquidityIx,
  rpcGate,
  sendTx,
  sleep,
  solTransferIx,
  swapIx,
  tokenBalance,
  tokenTransferIx,
} from './lib.js';

interface LeaderCtx {
  name: string;
  kp: Keypair;
  others: Keypair[]; // other own wallets (trap targets)
}

interface MintCtx {
  mint: PublicKey;
  symbol: string;
}

let stopping = false;
const timers = new Set<NodeJS.Timeout>();

function rand(): number {
  return Math.random();
}

function randInt(lo: number, hi: number): number {
  return lo + Math.floor(rand() * (hi - lo + 1));
}

function pick<T>(arr: readonly T[]): T {
  const v = arr[Math.floor(rand() * arr.length)];
  if (v === undefined) throw new Error('pick from empty array');
  return v;
}

/** bigint × fraction (4-decimal precision) */
function mulFrac(v: bigint, frac: number): bigint {
  return (v * BigInt(Math.round(frac * 10_000))) / 10_000n;
}

function log(leader: string, kind: string, mint: string, amounts: string, sig: string): void {
  console.log(`${new Date().toISOString()} leader=${leader} kind=${kind} mint=${mint} ${amounts} sig=${sig}`);
}

const RESERVE_LAMPORTS = 100_000_000n; // keep 0.1 SOL for fees/rent
const SLIPPAGE_NUM = 90n; // min_out = 90% of quote
const SLIPPAGE_DEN = 100n;

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function doBuy(conn: Connection, l: LeaderCtx, mints: MintCtx[]): Promise<void> {
  const m = pick(mints);
  const bal = await getBalanceLamports(conn, l.kp.publicKey);
  const spendable = bal > RESERVE_LAMPORTS ? bal - RESERVE_LAMPORTS : 0n;
  // Devnet guard window (pools ≈1.9 SOL): every §4 guard must pass at once.
  // The chase guard compares the COPY's effective price (quoted on the
  // post-leader pool, own impact included) vs leader_fill × 1.03, which
  // reduces to (leader_in + copy_in) ≤ 3% × pool_sol. With copy =
  // leader_in × alloc/equity (dust floor 0.02) and equity ≈ 0.47 SOL /
  // alloc 0.55, the window solves to a 0.021–0.023 SOL leader notional.
  const amountIn = 21_000_000n + BigInt(Math.floor(rand() * 2_000_000));
  if (spendable < 40_000_000n) {
    log(l.name, 'buy-skip', m.symbol, `reason=low-sol balance=${lamportsToSolStr(bal)}`, '-');
    return;
  }
  if (amountIn < 10_000_000n) {
    log(l.name, 'buy-skip', m.symbol, `reason=low-sol balance=${lamportsToSolStr(bal)}`, '-');
    return;
  }
  const pool = await fetchPool(conn, m.mint);
  if (pool === null) {
    log(l.name, 'buy-skip', m.symbol, 'reason=no-pool', '-');
    return;
  }
  const minOut = (ammQuote(pool, true, amountIn) * SLIPPAGE_NUM) / SLIPPAGE_DEN;
  const sig = await sendTx(
    conn,
    [ensureAtaIx(l.kp.publicKey, l.kp.publicKey, m.mint), swapIx(l.kp.publicKey, m.mint, true, amountIn, minOut)],
    l.kp,
    [],
    `buy(${l.name},${m.symbol})`,
  );
  log(l.name, 'buy', m.symbol, `sol_in=${lamportsToSolStr(amountIn)} min_out=${minOut}`, sig);
}

async function doSell(conn: Connection, l: LeaderCtx, mints: MintCtx[]): Promise<void> {
  // find held tokens
  const held: Array<{ m: MintCtx; qty: bigint }> = [];
  for (const m of mints) {
    const qty = await tokenBalance(conn, l.kp.publicKey, m.mint);
    if (qty > 0n) held.push({ m, qty });
  }
  if (held.length === 0) {
    log(l.name, 'sell-skip', '-', 'reason=no-holdings', '-');
    return;
  }
  const { m, qty } = pick(held);
  // 25% of sells are full exits (100% ≥ the 98% full-exit-mirror threshold)
  const fullExit = rand() < 0.25;
  const sellQty = fullExit ? qty : mulFrac(qty, 0.25 + rand() * 0.75);
  if (sellQty === 0n) {
    log(l.name, 'sell-skip', m.symbol, 'reason=zero-qty', '-');
    return;
  }
  const pool = await fetchPool(conn, m.mint);
  if (pool === null) {
    log(l.name, 'sell-skip', m.symbol, 'reason=no-pool', '-');
    return;
  }
  const minOut = (ammQuote(pool, false, sellQty) * SLIPPAGE_NUM) / SLIPPAGE_DEN;
  const sig = await sendTx(
    conn,
    [swapIx(l.kp.publicKey, m.mint, false, sellQty, minOut)],
    l.kp,
    [],
    `sell(${l.name},${m.symbol})`,
  );
  log(l.name, fullExit ? 'sell-full' : 'sell', m.symbol, `qty=${sellQty} of=${qty} min_out_sol=${lamportsToSolStr(minOut)}`, sig);
}

async function doTrap(conn: Connection, l: LeaderCtx, mints: MintCtx[]): Promise<void> {
  const which = randInt(0, 3);
  switch (which) {
    case 0: {
      // TRAP: SOL transfer to another own wallet — SOL delta with no token leg
      const to = pick(l.others);
      const lamports = BigInt(randInt(2, 6)) * 1_000_000n; // 0.002–0.006 SOL — classification cares about the shape, not the size; keep leader equity stable
      const sig = await sendTx(conn, [solTransferIx(l.kp.publicKey, to.publicKey, lamports)], l.kp, [], `trap-sol(${l.name})`);
      log(l.name, 'trap-sol-transfer', '-', `lamports=${lamports} to=${to.publicKey.toBase58().slice(0, 8)}`, sig);
      return;
    }
    case 1: {
      // TRAP: token transfer between own ATAs — token delta with no SOL leg
      const heldMint = await firstHeld(conn, l, mints);
      if (heldMint === null) return doTrap4Fallback(conn, l);
      const { m, qty } = heldMint;
      const to = pick(l.others);
      const amount = mulFrac(qty, 0.02); // small: token traps also move equity to another wallet
      if (amount === 0n) return doTrap4Fallback(conn, l);
      const sig = await sendTx(
        conn,
        [ensureAtaIx(l.kp.publicKey, to.publicKey, m.mint), tokenTransferIx(l.kp.publicKey, to.publicKey, m.mint, amount)],
        l.kp,
        [],
        `trap-token(${l.name})`,
      );
      log(l.name, 'trap-token-transfer', m.symbol, `qty=${amount} to=${to.publicKey.toBase58().slice(0, 8)}`, sig);
      return;
    }
    case 2: {
      // TRAP: airdrop request — SOL credit that is not a trade
      try {
        await rpcGate();
        const sig = await conn.requestAirdrop(l.kp.publicKey, Number(LAMPORTS_PER_SOL) / 10);
        log(l.name, 'trap-airdrop', '-', 'lamports=100000000', sig);
      } catch {
        log(l.name, 'trap-airdrop', '-', 'faucet-dry (ignored)', '-');
      }
      return;
    }
    default: {
      // TRAP: LP op — add_liquidity then remove_liquidity (>2 balance changes)
      const heldMint = await firstHeld(conn, l, mints);
      if (heldMint === null) return doTrap4Fallback(conn, l);
      const { m } = heldMint;
      // 0.002 SOL: test_amm remove_liquidity currently fails the runtime
      // lamport-sum check (devnet program bug, redeploy deferred), so the add
      // leg is a one-way donation to the pool — keep it tiny.
      const solAmt = 2_000_000n;
      const tokAmt = proportionalTokens(solAmt);
      if (heldMint.qty < tokAmt) return doTrap4Fallback(conn, l);
      const sigAdd = await sendTx(conn, [addLiquidityIx(l.kp.publicKey, m.mint, solAmt, tokAmt)], l.kp, [], `trap-lp-add(${l.name})`);
      log(l.name, 'trap-lp-add', m.symbol, `sol=${lamportsToSolStr(solAmt)} tok=${tokAmt}`, sigAdd);
      await sleep(2000);
      const sigRem = await sendTx(conn, [removeLiquidityIx(l.kp.publicKey, m.mint, solAmt, tokAmt)], l.kp, [], `trap-lp-remove(${l.name})`);
      log(l.name, 'trap-lp-remove', m.symbol, `sol=${lamportsToSolStr(solAmt)} tok=${tokAmt}`, sigRem);
      return;
    }
  }
}

async function firstHeld(conn: Connection, l: LeaderCtx, mints: MintCtx[]): Promise<{ m: MintCtx; qty: bigint } | null> {
  const shuffled = [...mints].sort(() => rand() - 0.5);
  for (const m of shuffled) {
    const qty = await tokenBalance(conn, l.kp.publicKey, m.mint);
    if (qty > 0n) return { m, qty };
  }
  return null;
}

async function doTrap4Fallback(conn: Connection, l: LeaderCtx): Promise<void> {
  // fallback trap when no tokens held: plain SOL self-shuffle
  const to = pick(l.others);
  const lamports = 5_000_000n;
  const sig = await sendTx(conn, [solTransferIx(l.kp.publicKey, to.publicKey, lamports)], l.kp, [], `trap-fallback(${l.name})`);
  log(l.name, 'trap-sol-transfer', '-', `lamports=${lamports} to=${to.publicKey.toBase58().slice(0, 8)} (fallback)`, sig);
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

async function actOnce(conn: Connection, l: LeaderCtx, mints: MintCtx[]): Promise<void> {
  const r = rand();
  try {
    if (r < 0.55) await doBuy(conn, l, mints);
    else if (r < 0.85) await doSell(conn, l, mints);
    else await doTrap(conn, l, mints);
  } catch (e) {
    console.error(`${new Date().toISOString()} leader=${l.name} kind=error msg=${e instanceof Error ? e.message : String(e)}`);
  }
}

function scheduleLeader(conn: Connection, l: LeaderCtx, mints: MintCtx[], baseIntervalS: number): void {
  if (stopping) return;
  const jitter = 0.5 + rand(); // ±50% → factor in [0.5, 1.5)
  const delayMs = Math.max(1000, Math.round(baseIntervalS * 1000 * jitter));
  const t = setTimeout(() => {
    timers.delete(t);
    void actOnce(conn, l, mints).finally(() => scheduleLeader(conn, l, mints, baseIntervalS));
  }, delayMs);
  timers.add(t);
}

function main(): void {
  const env = loadEnv();
  const sj: StrategiesJson | null = readStrategiesJson();
  if (sj === null || sj.strategies.length === 0 || sj.mints.length === 0) {
    console.error('FATAL: .keys/strategies.json missing or empty — run `pnpm boot` first.');
    process.exit(1);
  }
  const conn = getConnection();
  const leaderKps = sj.strategies.map((s) => loadKeypair(s.keyfile));
  const mints: MintCtx[] = sj.mints.map((m) => ({ mint: new PublicKey(m.mint), symbol: m.symbol }));
  // LEADER_ONLY=<name> restricts the loop to one leader. Idle leaders with
  // spendable<min would otherwise sell one-directionally and slowly drain the
  // SYN pools' SOL below the ~1.2 SOL guard-window floor.
  const only = process.env.LEADER_ONLY;
  const leaders: LeaderCtx[] = sj.strategies
    .map((s, i) => {
      const kp = leaderKps[i];
      if (kp === undefined) throw new Error('unreachable');
      return {
        name: s.name,
        kp,
        others: leaderKps.filter((_, j) => j !== i),
      };
    })
    .filter((l) => only === undefined || l.name === only);
  if (leaders.length === 0) {
    console.error(`FATAL: LEADER_ONLY=${only} matches no strategy.`);
    process.exit(1);
  }

  console.log(
    `leader loop up: ${leaders.length} leaders × ${mints.length} mints, ` +
      `interval ${env.leaderIntervalS}s ±50%, weights buy 55% / sell 30% / trap 15%`,
  );
  for (const l of leaders) scheduleLeader(conn, l, mints, env.leaderIntervalS);

  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal} received — stopping leader loop (in-flight txs finish, no new actions)`);
    for (const t of timers) clearTimeout(t);
    timers.clear();
    // give any in-flight sendTx a moment, then exit
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();

/**
 * register-extra.ts — one-off: register sids 4 (Pulse) and 5 (Drift) on-chain
 * so the Strategies tab can mirror all 5 HL leaders (leaderIds 102/103).
 *
 * IDEMPOTENT: skips any sid whose strategy PDA already exists. Signed by ops
 * (the Config admin), same RPC + max_aum formula as boot.ts step 4b
 * (PRD §2.5: max_aum = 0.25 × median_pool_liquidity ÷ typical_position_fraction).
 *
 * Run: npx tsx src/register-extra.ts   (from tools/synth)
 *
 * Deliberately does NOT touch the boot flow, fund leader wallets, seed SYN
 * inventory, or start leader loops (guard-window 2026-08).
 */
import { strategyPda } from '@rexfun/shared';
import {
  KEY_FILES,
  type SynthEnv,
  accountExists,
  getAccountInfoRetry,
  getConnection,
  lamportsToSolStr,
  loadEnv,
  loadKeypair,
  registerStrategyIx,
  sendTx,
  solToLamports,
} from './lib.js';

// Same base depths as boot.ts (SYNTH_BASE_DEPTHS_SOL) — needed to reproduce
// the exact max_aum the other sids were registered with.
const SYNTH_BASE_DEPTHS_SOL = [0.5, 0.8, 1.0, 1.25, 1.6, 2.0];

interface ExtraPlan {
  sid: number;
  name: string;
  riskBand: number;
  /** typical position fraction per PRD §2.1 bands (Low 10%, Med 25%, High 50%) */
  positionFraction: number;
  keyfile: string;
}

const EXTRA_PLAN: ExtraPlan[] = [
  { sid: 4, name: 'Pulse', riskBand: 1, positionFraction: 0.25, keyfile: '.keys/strategy_dev_4.json' },
  { sid: 5, name: 'Drift', riskBand: 0, positionFraction: 0.1, keyfile: '.keys/strategy_dev_5.json' },
];

function synthDepthLamports(env: SynthEnv, i: number): bigint {
  const base = SYNTH_BASE_DEPTHS_SOL[i];
  if (base === undefined) throw new Error(`no base depth for synth index ${i}`);
  const scaled = solToLamports(base * (env.poolDepthSol / 2));
  const floor = solToLamports(env.minPoolSol * 1.2);
  return scaled > floor ? scaled : floor;
}

function medianDepthLamports(env: SynthEnv): bigint {
  const depths = SYNTH_BASE_DEPTHS_SOL.map((_, i) => synthDepthLamports(env, i)).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const mid = depths.length / 2;
  const lo = depths[mid - 1];
  const hi = depths[mid];
  if (lo === undefined || hi === undefined) throw new Error('unreachable');
  return (lo + hi) / 2n;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const conn = getConnection();
  const ops = loadKeypair(KEY_FILES.ops);
  const median = medianDepthLamports(env);

  for (const plan of EXTRA_PLAN) {
    const pda = strategyPda(plan.sid);
    if (await accountExists(conn, pda)) {
      console.log(`[register-extra] sid=${plan.sid} (${plan.name}) already registered — skipping (${pda.toBase58()})`);
      continue;
    }
    const leader = loadKeypair(plan.keyfile);
    const fracBps = BigInt(Math.round(plan.positionFraction * 10_000));
    const maxAum = (median * 2500n) / fracBps;
    const sig = await sendTx(
      conn,
      [registerStrategyIx(ops.publicKey, plan.sid, leader.publicKey, plan.name, plan.riskBand, maxAum)],
      ops,
      [],
      `register_strategy(${plan.name})`,
    );
    console.log(
      `[register-extra] registered sid=${plan.sid} ${plan.name} band=${plan.riskBand} ` +
        `max_aum=${lamportsToSolStr(maxAum)} SOL pda=${pda.toBase58()} sig=${sig}`,
    );
  }

  // verify: both PDAs must exist
  for (const plan of EXTRA_PLAN) {
    const pda = strategyPda(plan.sid);
    const info = await getAccountInfoRetry(conn, pda);
    if (info === null) throw new Error(`strategy PDA sid=${plan.sid} missing after register`);
    console.log(`[register-extra] verified sid=${plan.sid} PDA ${pda.toBase58()} (${info.data.length} bytes)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

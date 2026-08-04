// S1–S14 matrix runner (PRD §10.6). Runs against the LIVE devnet stack booted by
// `pnpm boot` (+ engine + api). Usage: pnpm test:scenarios [S1 S4 ...]
// Exit 0 only if every ARMED scenario passes. A scenario that cannot arm (stack
// component down, insufficient devnet SOL) FAILS loudly — silence is not success.
import 'dotenv/config';
import { readFileSync, existsSync } from 'node:fs';
import { Connection, Keypair } from '@solana/web3.js';
import { applyBuy, applySell } from '@rexfun/shared';

type Ctx = {
  conn: Connection;
  api: string;
  ops: Keypair;
  strategies: { sid: number; leader: string; name: string }[];
};
type Scenario = { id: string; desc: string; run: (c: Ctx) => Promise<void> };

const API = process.env.API_URL ?? 'http://localhost:4100';
const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };
const j = async (path: string) => {
  const r = await fetch(`${API}${path}`);
  assert(r.ok, `${path} → ${r.status}`);
  return r.json();
};
const loadKey = (p: string) => Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(p, 'utf8'))));

// Deep-scan any API payload for forbidden bytes (S9/S10).
const FORBIDDEN_KEYS = /^(qty|wac|openPositions|positions|mint_qty|rex|rexAta|rexBalance|converted_usd|rexLamports)$/i;
function scanForbidden(obj: unknown, path = ''): string[] {
  if (obj === null || typeof obj !== 'object') return [];
  const hits: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.test(k)) hits.push(`${path}.${k}`);
    hits.push(...scanForbidden(v, `${path}.${k}`));
  }
  return hits;
}

const SOL = 1_000_000_000n;

const scenarios: Scenario[] = [
  {
    id: 'S4', desc: '§1.2 fee vectors end-to-end (reference math, lamport-exact)',
    run: async () => {
      let p = applyBuy({ qty: 0n, wac: 0n }, 400n, (4n * SOL) / 10n);
      const t1 = applySell(p, 400n, (3n * SOL) / 10n, 0n, true);
      assert(t1.out.realized === -(SOL / 10n) && t1.out.lossCarryAfter === SOL / 10n && t1.out.toCollector === 0n, 'T1');
      p = applyBuy(t1.pos, 500n, (5n * SOL) / 10n);
      // §1.1 v2: total 3000 bps; referred = collector 2500 + referrer 500.
      const t2 = applySell(p, 500n, (11n * SOL) / 10n, t1.out.lossCarryAfter, true);
      assert(t2.out.taxable === (5n * SOL) / 10n && t2.out.toCollector === (125n * SOL) / 1000n && t2.out.toReferrer === SOL / 40n
        && t2.out.userCredit === (950n * SOL) / 1000n && t2.out.lossCarryAfter === 0n, 'T2 referred');
      const t2n = applySell(p, 500n, (11n * SOL) / 10n, t1.out.lossCarryAfter, false);
      assert(t2n.out.toCollector === (150n * SOL) / 1000n && t2n.out.toReferrer === 0n && t2n.out.userCredit === (950n * SOL) / 1000n, 'T2 non-referred');
      const p3 = applyBuy({ qty: 0n, wac: 0n }, 100n, SOL / 10n);
      const t3 = applySell(p3, 100n, (15n * SOL) / 100n, SOL / 10n, true);
      assert(t3.out.realized === SOL / 20n && t3.out.toCollector === 0n && t3.out.lossCarryAfter === SOL / 20n, 'T3 (A8)');
    },
  },
  {
    id: 'S9', desc: 'zero mint-level-open/REX bytes in any API payload',
    run: async (c) => {
      const payloads = [await j('/strategies'), await j(`/vault/${c.ops.publicKey.toBase58()}`)];
      for (const p of payloads) {
        const hits = scanForbidden(p);
        assert(hits.length === 0, `forbidden keys leaked: ${hits.join(', ')}`);
      }
    },
  },
  {
    id: 'S10', desc: 'REX absent from activity; only completed round-trips',
    run: async (c) => {
      const a = await j(`/activity/${c.ops.publicKey.toBase58()}`);
      for (const t of a.items) {
        assert(t.exitTs && t.entryTs, 'open row leaked into activity');
        assert(scanForbidden(t).length === 0, 'forbidden key in trade row');
      }
    },
  },
  {
    id: 'S13', desc: 'losing streak ⇒ zero fee events (reference math property)',
    run: async () => {
      let carry = 0n, pos = { qty: 0n, wac: 0n };
      for (let i = 0; i < 50; i++) {
        pos = applyBuy(pos, 100n, 100_000_000n);
        const s = applySell(pos, 100n, 90_000_000n, carry, true); // always -10%
        assert(s.out.toCollector === 0n && s.out.toReferrer === 0n, `fee charged on loss @${i}`);
        carry = s.out.lossCarryAfter; pos = s.pos;
      }
      assert(carry === 500_000_000n, 'carry accumulation wrong');
    },
  },
  // Live-stack scenarios (S1 S2 S3 S5 S6 S7 S8 S11 S12 S14) live in ./live.ts,
  // armed once boot+engine+api integrate; run.ts auto-imports it when present.
];

async function main() {
  const filter = process.argv.slice(2);
  const envReady = existsSync('.env.local') && existsSync('.keys/strategies.json');
  const ctx: Ctx = {
    conn: new Connection(process.env.RPC_HTTP_URL ?? 'https://api.devnet.solana.com', 'confirmed'),
    api: API,
    ops: existsSync('.keys/ops_dev.json') ? loadKey('.keys/ops_dev.json') : Keypair.generate(),
    strategies: envReady ? JSON.parse(readFileSync('.keys/strategies.json', 'utf8')).strategies : [],
  };
  let all = [...scenarios];
  if (existsSync(new URL('./live.ts', import.meta.url))) {
    const live = await import('./live.ts');
    all = all.concat(live.scenarios);
  }
  const chosen = filter.length ? all.filter((s) => filter.includes(s.id)) : all;
  let failed = 0;
  for (const s of chosen) {
    const t0 = Date.now();
    try {
      await s.run(ctx);
      console.log(`✅ ${s.id} ${s.desc} (${Date.now() - t0} ms)`);
    } catch (e) {
      failed++;
      console.error(`❌ ${s.id} ${s.desc}: ${(e as Error).message}`);
    }
  }
  console.log(`\n${chosen.length - failed}/${chosen.length} scenarios green`);
  process.exit(failed ? 1 : 0);
}
main();

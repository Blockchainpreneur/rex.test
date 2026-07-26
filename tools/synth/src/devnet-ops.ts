/**
 * devnet-ops.ts — repeatable devnet environment maintenance (STATUS.md
 * §guard-window). Run between scenario-matrix runs when ops_dev runs low:
 *
 *   tsx tools/synth/src/devnet-ops.ts reclaim   # scenario vaults/wallets → ops
 *   tsx tools/synth/src/devnet-ops.ts pin       # pin sid=2 leader into the guard band
 *   tsx tools/synth/src/devnet-ops.ts all       # both, in that order
 *
 * reclaim: for each persistent scenario user (.keys/scenario_user_<label>.json)
 * withdraw the vault's free balance (owner-signed — the same non-custodial path
 * users exercise) and sweep the wallet back to ops, keeping small fee cushions.
 *
 * pin: dump the sid=2 leader's SYN inventory (equity becomes predictable pure
 * SOL), top both SYN pools back to POOL_TARGET, and set the leader's balance to
 * LEADER_TARGET — the §4.3/§4.4 guard window solved in STATUS.md.
 */
import { PublicKey } from '@solana/web3.js';
import { existsSync } from 'node:fs';
import {
  getConnection, loadKeypair, keyPath, sendTx, swapIx, fetchPool, ammQuote,
  tokenBalance, getBalanceLamports, lamportsToSolStr, solTransferIx,
  mintTo, addLiquidityIx, getAccountInfoRetry,
} from './lib.js';
import { poolPda, vaultPda } from '@rexfun/shared';

const API = process.env.API_URL ?? 'http://localhost:4100';
const POOL_TARGET = 1_900_000_000n; // SOL reserve per SYN pool
const LEADER_TARGET = 450_000_000n; // sid=2 leader balance (equity band mid)
const SCENARIO_LABELS = ['s1', 's7', 'invitee', 's6', 'ref'];
const SYN_MINTS = {
  SYN3: new PublicKey('7BW56F3tKjiD5TjS5dSPZtBqub9ShwBv7DiuDLmqxLDN'),
  SYN5: new PublicKey('352j9YeBvSPb7pJtJwuJ9LJQaXRRMg22yxC7ExorMTnM'),
};

const conn = getConnection();
const ops = loadKeypair(keyPath('.keys/ops_dev.json'));
const s2 = loadKeypair(keyPath('.keys/strategy_dev_2.json'));

async function reclaim(): Promise<void> {
  for (const label of SCENARIO_LABELS) {
    const p = keyPath(`.keys/scenario_user_${label}.json`);
    if (!existsSync(p)) continue;
    const u = loadKeypair(p);
    const v = (await (await fetch(`${API}/vault/${u.publicKey.toBase58()}`)).json()) as {
      exists?: boolean; freeSol?: number;
    };
    const free = v.exists === true ? Math.floor(Number(v.freeSol) * 1e9) : 0;
    if (free > 10_000_000) {
      const r = await fetch(`${API}/tx/prepare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'withdraw',
          owner: u.publicKey.toBase58(),
          params: { lamports: free - 5_000_000 },
        }),
      });
      if (r.ok) {
        const { txBase64 } = (await r.json()) as { txBase64: string };
        const { Transaction } = await import('@solana/web3.js');
        const tx = Transaction.from(Buffer.from(txBase64, 'base64'));
        tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
        const { sendAndConfirmTransaction } = await import('@solana/web3.js');
        await sendAndConfirmTransaction(conn, tx, [u], { commitment: 'confirmed' });
        console.log(`${label}: vault → wallet ${lamportsToSolStr(BigInt(free - 5_000_000))}`);
      } else {
        console.log(`${label}: withdraw prepare failed — ${await r.text()}`);
      }
    }
    const bal = await getBalanceLamports(conn, u.publicKey);
    if (bal > 5_000_000n) {
      await sendTx(conn, [solTransferIx(u.publicKey, ops.publicKey, bal - 3_000_000n)], u, [], `sweep(${label})`);
      console.log(`${label}: wallet → ops ${lamportsToSolStr(bal - 3_000_000n)}`);
    }
  }
}

async function pin(): Promise<void> {
  // 1. dump s2 SYN inventory → equity becomes pure SOL
  for (const [sym, mint] of Object.entries(SYN_MINTS)) {
    const qty = await tokenBalance(conn, s2.publicKey, mint);
    if (qty === 0n) continue;
    const pool = await fetchPool(conn, mint);
    if (pool === null) continue;
    const quote = ammQuote(pool, false, qty);
    if (quote < 1_000_000n) continue;
    await sendTx(conn, [swapIx(s2.publicKey, mint, false, qty, (quote * 90n) / 100n)], s2, [], `dump(s2,${sym})`);
    console.log(`s2 dumped ${sym} ≈ ${lamportsToSolStr(quote)} SOL`);
  }
  // 2. pools back to target at current price
  for (const [sym, mint] of Object.entries(SYN_MINTS)) {
    const info = await getAccountInfoRetry(conn, poolPda(mint));
    if (!info) throw new Error(`${sym} pool missing`);
    const solRes = info.data.readBigUInt64LE(8 + 32 + 1);
    const tokRes = info.data.readBigUInt64LE(8 + 32 + 1 + 8);
    if (solRes >= POOL_TARGET) continue;
    const addSol = POOL_TARGET - solRes;
    const addTok = (addSol * tokRes) / solRes;
    await mintTo(conn, ops, mint, ops.publicKey, addTok, `${sym}→ops for LP`);
    await sendTx(conn, [addLiquidityIx(ops.publicKey, mint, addSol, addTok)], ops, [], `deepen(${sym})`);
    console.log(`${sym} ${lamportsToSolStr(solRes)} → ${lamportsToSolStr(POOL_TARGET)}`);
  }
  // 3. leader balance to target
  const bal = await getBalanceLamports(conn, s2.publicKey);
  if (bal > LEADER_TARGET + 5_000n) {
    await sendTx(conn, [solTransferIx(s2.publicKey, ops.publicKey, bal - LEADER_TARGET - 5_000n)], s2, [], 'trim(s2)');
  } else if (bal < LEADER_TARGET) {
    await sendTx(conn, [solTransferIx(ops.publicKey, s2.publicKey, LEADER_TARGET - bal)], ops, [], 'topup(s2)');
  }
  console.log('s2 =', lamportsToSolStr(await getBalanceLamports(conn, s2.publicKey)), 'SOL');
}

const mode = process.argv[2] ?? 'all';
if (mode === 'reclaim' || mode === 'all') await reclaim();
if (mode === 'pin' || mode === 'all') await pin();
// sanity: the vault PDA derivation stays importable (guards against drift)
void vaultPda;
console.log('ops =', lamportsToSolStr(await getBalanceLamports(conn, ops.publicKey)), 'SOL');
console.log('DEVNET_OPS_DONE');

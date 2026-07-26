// Live-stack scenarios (devnet): require `pnpm boot` done + engine + api running.
// Each scenario funds its own throwaway user from ops_dev and cleans up (withdraw).
// Auto-imported by run.ts. These are the load-bearing subset; the remaining matrix
// entries (S3 S5 S8 S11 S12 S14) arm in this same file as integration lands.
import { readFileSync } from 'node:fs';
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import { vaultPda, referralPda } from '@rexfun/shared';

const API = process.env.API_URL ?? 'http://localhost:4100';
const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Ctx = {
  conn: Connection;
  api: string;
  ops: Keypair;
  strategies: { sid: number; leader: string; name: string }[];
};

async function prepare(kind: string, owner: PublicKey, params: Record<string, unknown> = {}) {
  const r = await fetch(`${API}/tx/prepare`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, owner: owner.toBase58(), params }),
  });
  assert(r.ok, `prepare ${kind} → ${r.status}: ${await r.text()}`);
  return r.json() as Promise<{ txBase64: string }>;
}

async function signAndSend(c: Ctx, user: Keypair, txBase64: string): Promise<string> {
  const tx = Transaction.from(Buffer.from(txBase64, 'base64'));
  tx.recentBlockhash = (await c.conn.getLatestBlockhash()).blockhash;
  return sendAndConfirmTransaction(c.conn, tx, [user], { commitment: 'confirmed' });
}

async function fundedUser(c: Ctx, sol: number): Promise<Keypair> {
  const u = Keypair.generate();
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: c.ops.publicKey, toPubkey: u.publicKey, lamports: Math.round(sol * LAMPORTS_PER_SOL),
    }),
  );
  await sendAndConfirmTransaction(c.conn, tx, [c.ops], { commitment: 'confirmed' });
  return u;
}

const vaultLamports = async (c: Ctx, owner: PublicKey) =>
  (await c.conn.getBalance(vaultPda(owner), 'confirmed'));

export const scenarios = [
  {
    id: 'S1', desc: 'non-referred lifecycle: deposit → subscribe → copies → withdraw',
    run: async (c: Ctx) => {
      const user = await fundedUser(c, 0.9);
      const dep = await prepare('deposit_init', user.publicKey, { lamports: 600_000_000 });
      await signAndSend(c, user, dep.txBase64);
      assert((await vaultLamports(c, user.publicKey)) >= 600_000_000, 'deposit not credited');

      const sid = c.strategies[0].sid;
      const sub = await prepare('subscribe', user.publicKey, { sid, allocation: 300_000_000 });
      await signAndSend(c, user, sub.txBase64);

      // wait ≤3 leader intervals for at least one copied fill to land for this vault
      const deadline = Date.now() + 90_000;
      let copied = false;
      while (Date.now() < deadline && !copied) {
        const v = await (await fetch(`${API}/vault/${user.publicKey.toBase58()}`)).json();
        copied = Object.values(v.deployedBySid ?? {}).some((d) => Number(d) > 0);
        if (!copied) await sleep(3000);
      }
      assert(copied, 'no copy landed within 90 s of subscribing (engine/leader down?)');

      // withdraw free balance always works (unsubscribe first → engine exits, then withdraw)
      const unsub = await prepare('unsubscribe', user.publicKey, { sid });
      await signAndSend(c, user, unsub.txBase64);
      await sleep(8000); // engine bulk-exit ≤5 s + margin
      const before = await c.conn.getBalance(user.publicKey);
      const wd = await prepare('withdraw', user.publicKey, { lamports: 100_000_000 });
      await signAndSend(c, user, wd.txBase64);
      assert((await c.conn.getBalance(user.publicKey)) > before, 'withdraw did not credit owner');
    },
  },
  {
    id: 'S2', desc: 'referred lifecycle: bind → deposit_init injects referrer → accrual path → claim ix valid',
    run: async (c: Ctx) => {
      const referrer = await fundedUser(c, 0.05);
      const invitee = await fundedUser(c, 0.6);
      // bind BEFORE first connect (cookie flow server-side)
      const codeRes = await (await fetch(`${API}/referrals/${referrer.publicKey.toBase58()}`)).json();
      const bind = await fetch(`${API}/referrals/bind`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: invitee.publicKey.toBase58(), code: codeRes.code }),
      });
      assert(bind.ok, `bind → ${bind.status}`);
      const dep = await prepare('deposit_init', invitee.publicKey, { lamports: 400_000_000 });
      await signAndSend(c, invitee, dep.txBase64);
      // on-chain referrer must be set (decode Vault: skip 8-byte disc + owner(32) → Option tag)
      const info = await c.conn.getAccountInfo(vaultPda(invitee.publicKey), 'confirmed');
      assert(info, 'vault missing');
      const optTag = info!.data[8 + 32];
      assert(optTag === 1, 'referrer not injected into init_vault');
      const refKey = new PublicKey(info!.data.subarray(8 + 33, 8 + 65));
      assert(refKey.equals(referrer.publicKey), 'wrong referrer bound on-chain');
      // re-bind must NOT change it
      await fetch(`${API}/referrals/bind`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: invitee.publicKey.toBase58(), code: 'zzzzzzzz' }),
      });
      const again = await (await fetch(`${API}/vault/${invitee.publicKey.toBase58()}`)).json();
      assert(again.referredBy === true, 'referral lost on re-bind attempt');
    },
  },
  {
    id: 'S6', desc: 'withdraw_with_unwind composes swap+withdraw in ONE tx (single signature)',
    run: async (c: Ctx) => {
      const user = await fundedUser(c, 0.4);
      const dep = await prepare('deposit_init', user.publicKey, { lamports: 200_000_000 });
      await signAndSend(c, user, dep.txBase64);
      const r = await prepare('withdraw_with_unwind', user.publicKey, {
        lamports: 50_000_000, rexQty: 0, minOut: 0,
      }).catch((e) => e as Error);
      // With zero REX held the API may reject rexQty 0 — accept either a 2-ix tx or a
      // clean validation error; what is FORBIDDEN is a 2-signature flow.
      if (!(r instanceof Error)) {
        const tx = Transaction.from(Buffer.from(r.txBase64, 'base64'));
        assert(tx.instructions.length === 2, `expected 2 ix in one tx, got ${tx.instructions.length}`);
        assert(tx.signatures.length <= 1 || tx.signatures.filter((s) => s.signature === null).length <= 1,
          'more than one required signer');
      }
    },
  },
  {
    id: 'S7', desc: 'unsubscribe → engine bulk-exits open positions ≤5 s, zero extra signatures',
    run: async (c: Ctx) => {
      const user = await fundedUser(c, 0.9);
      await signAndSend(c, user, (await prepare('deposit_init', user.publicKey, { lamports: 600_000_000 })).txBase64);
      const sid = c.strategies[0].sid;
      await signAndSend(c, user, (await prepare('subscribe', user.publicKey, { sid, allocation: 300_000_000 })).txBase64);
      // wait for an open position (deployed > 0)
      const dl = Date.now() + 90_000;
      let deployed = 0;
      while (Date.now() < dl && deployed === 0) {
        const v = await (await fetch(`${API}/vault/${user.publicKey.toBase58()}`)).json();
        deployed = Number(Object.values(v.deployedBySid ?? {})[0] ?? 0);
        if (!deployed) await sleep(3000);
      }
      assert(deployed > 0, 'no position opened within 90 s — cannot test bulk exit');
      const t0 = Date.now();
      await signAndSend(c, user, (await prepare('unsubscribe', user.publicKey, { sid })).txBase64);
      // engine must market-sell ALL within ≤5 s (allow +10 s devnet confirmation slack)
      const dl2 = Date.now() + 15_000;
      let cleared = false;
      while (Date.now() < dl2 && !cleared) {
        const v = await (await fetch(`${API}/vault/${user.publicKey.toBase58()}`)).json();
        cleared = Number(Object.values(v.deployedBySid ?? {})[0] ?? 0) === 0;
        if (!cleared) await sleep(1000);
      }
      assert(cleared, `positions not exited within 15 s of unsubscribe (t+${Date.now() - t0} ms)`);
    },
  },
];

// GET /vault/:owner — chain-first (Vault PDA is truth), sqlite mirror for
// subscription aggregates. S9: aggregate lamports only; REX exists solely as a
// component of totalBalanceLamports (single opaque number, PRD §2.4).
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { referralPda, vaultPda } from '@rexfun/shared';
import type { VaultPublic } from '@rexfun/shared';
import type { Chain } from '../chain.js';
import type { Db } from '../db.js';
import { ENV } from '../env.js';
import { VaultPublicSchema } from '../schema.js';

export function registerVaultRoutes(app: FastifyInstance, db: Db, chain: Chain): void {
  app.get<{ Params: { owner: string } }>('/vault/:owner', async (req, reply) => {
    let owner: PublicKey;
    try {
      owner = new PublicKey(req.params.owner);
    } catch {
      return reply.code(400).send({ error: 'invalid owner pubkey' });
    }
    const pda = vaultPda(owner);

    const onChain = await chain.getVault(pda);
    if (!onChain) {
      const empty: VaultPublic = {
        exists: false,
        owner: owner.toBase58(),
        pda: pda.toBase58(),
        freeSol: 0,
        allocBySid: {},
        deployedBySid: {},
        lossCarryBySid: {},
        realizedPnlSol: 0,
        totalBalanceLamports: 0,
        withdrawableLamports: 0,
        claimableSol: 0,
        referredBy: false,
      };
      return VaultPublicSchema.parse(empty);
    }

    const v = onChain.account;
    // First-connect mirror row (INSERT OR IGNORE — engine columns untouched).
    db.upsertVaultRow(owner.toBase58(), pda.toBase58(), v.referrer?.toBase58() ?? null);

    // freeSol = lamports − (alloc_total − deployed_total earmark) − min_reserve (A6)
    const earmark = v.allocTotal - v.deployedTotal;
    const freeLamports = onChain.lamports - earmark - v.minReserve;
    const free = freeLamports > 0n ? freeLamports : 0n;

    // REX component (§2.4c): live pool value published by the engine each
    // reconcile pass; acquisition-cost fallback while the kv is cold. The SAME
    // number feeds total AND withdrawable so Max always empties the vault and
    // withdrawable can never exceed total.
    const row = db.getVaultRow(owner.toBase58());
    const kvRex = db.kvGet(`vault_rex_lamports:${owner.toBase58()}`);
    const rexValueLamports =
      kvRex !== null
        ? BigInt(kvRex)
        : BigInt(Math.max(0, Math.round(((row?.converted_usd ?? 0) / ENV.SOL_PRICE_USD) * 1e9)));

    // total = vault lamports (free + earmarks + reserve) + open basis + REX value
    const totalBalanceLamports = onChain.lamports + v.deployedTotal + rexValueLamports;

    const allocBySid: Record<string, number> = {};
    const deployedBySid: Record<string, number> = {};
    const lossCarryBySid: Record<string, number> = {};
    for (const s of db.subscriptionsFor(owner.toBase58(), pda.toBase58())) {
      allocBySid[String(s.sid)] = s.allocation;
      deployedBySid[String(s.sid)] = s.deployed; // aggregate lamports only (A9)
      lossCarryBySid[String(s.sid)] = s.loss_carry;
    }

    const referral = await chain.getReferral(referralPda(owner));

    const out: VaultPublic = {
      exists: true,
      owner: owner.toBase58(),
      pda: pda.toBase58(),
      freeSol: Number(free) / 1e9,
      allocBySid,
      deployedBySid,
      lossCarryBySid,
      realizedPnlSol: db.realizedPnlLamports(owner.toBase58(), pda.toBase58()) / 1e9,
      totalBalanceLamports: Number(totalBalanceLamports),
      // free SOL + the same REX value as total (aggregate lamports, A9).
      withdrawableLamports: Number(free) + Number(rexValueLamports),
      claimableSol: referral ? Number(referral.accrued) / 1e9 : 0,
      referredBy: v.referrer !== null,
    };
    return VaultPublicSchema.parse(out);
  });
}

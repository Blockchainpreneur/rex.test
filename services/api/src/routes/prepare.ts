// POST /tx/prepare — server composes UNSIGNED transactions; fee payer = owner;
// the server never holds or touches a private key (PRD §7). Composition itself
// is pure (src/anchorIx.ts); this route only gathers context (chain + mirror).
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { vaultPda } from '@rexfun/shared';
import { composeTx, toBase64Unsigned, type PrepareParams } from '../anchorIx.js';
import type { Chain } from '../chain.js';
import type { Db } from '../db.js';
import { ENV } from '../env.js';
import { PrepareRequestSchema, PrepareResponseSchema } from '../schema.js';

export function registerPrepareRoutes(app: FastifyInstance, db: Db, chain: Chain): void {
  app.post('/tx/prepare', async (req, reply) => {
    const parsed = PrepareRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid prepare request' });
    }
    const { kind, owner: ownerRaw, params } = parsed.data;

    let owner: PublicKey;
    try {
      owner = new PublicKey(ownerRaw);
    } catch {
      return reply.code(400).send({ error: 'invalid owner pubkey' });
    }
    const ownerB58 = owner.toBase58();
    const pda = vaultPda(owner);

    // Vault existence only matters for deposit_init (init_vault + deposit in one tx).
    const vaultExists =
      kind === 'deposit_init' ? (await chain.getVault(pda)) !== null : true;

    // Bound referrer per PRD §6.4 — injected into init_vault on first deposit.
    const refRow = db.getReferralRow(ownerB58);
    let referrer: PublicKey | null = null;
    if (refRow?.referrer && refRow.referrer !== ownerB58) {
      try {
        referrer = new PublicKey(refRow.referrer);
      } catch {
        referrer = null;
      }
    }

    const activeSids = db
      .subscriptionsFor(ownerB58, pda.toBase58())
      .filter((s) => s.active === 1)
      .map((s) => s.sid);

    const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();

    const bigintParams: PrepareParams = {
      lamports: params.lamports !== undefined ? BigInt(params.lamports) : undefined,
      sid: params.sid,
      allocation: params.allocation !== undefined ? BigInt(params.allocation) : undefined,
      rexQty: params.rexQty !== undefined ? BigInt(params.rexQty) : undefined,
      minOut: params.minOut !== undefined ? BigInt(params.minOut) : undefined,
    };

    let txBase64: string;
    try {
      const tx = composeTx(kind, owner, bigintParams, {
        vaultExists,
        referrer,
        activeSids,
        rexMint: ENV.REX_MINT ? new PublicKey(ENV.REX_MINT) : null,
        ammProgram: new PublicKey(ENV.TEST_AMM_ID),
        blockhash,
        lastValidBlockHeight,
      });
      txBase64 = toBase64Unsigned(tx);
    } catch (e) {
      return reply
        .code(400)
        .send({ error: e instanceof Error ? e.message : 'compose failed' });
    }

    return PrepareResponseSchema.parse({ txBase64, blockhash, lastValidBlockHeight });
  });
}

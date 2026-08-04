// GET /referrals/:owner + POST /referrals/bind — PRD §6.4 (devnet product).
// Devnet enforces first-write-wins + referrer≠self only. The full mainnet
// anti-abuse gate (shared funding source, on-chain interaction, circularity,
// 7-day hold — PRD-MAINNET §7.7) lives in src/fund/referrals.ts `checkBind`
// and MUST be wired here at M6, when funding-source data exists to feed it.
// Binding is first-ever-connect only: INSERT OR IGNORE, never re-bind. A wallet
// whose first connect carried no code is permanently referrer-less.
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { referralPda, vaultPda } from '@rexfun/shared';
import type { ReferralsPublic } from '@rexfun/shared';
import type { Chain } from '../chain.js';
import type { Db } from '../db.js';
import { ensureReferralRow, walletForCode } from '../referralCode.js';
import {
  BindRequestSchema,
  BindResponseSchema,
  ReferralsPublicSchema,
} from '../schema.js';

export function registerReferralsRoutes(app: FastifyInstance, db: Db, chain: Chain): void {
  app.get<{ Params: { owner: string } }>('/referrals/:owner', async (req, reply) => {
    let owner: PublicKey;
    try {
      owner = new PublicKey(req.params.owner);
    } catch {
      return reply.code(400).send({ error: 'invalid owner pubkey' });
    }
    const wallet = owner.toBase58();

    // Every wallet gets its code at row creation (no referrer implied).
    const { code } = ensureReferralRow(db, wallet, null);

    const referral = await chain.getReferral(referralPda(owner));

    const out: ReferralsPublic = {
      code,
      url: `https://rex.fun/r/${code}`,
      invited: db.countInvited(wallet),
      active: db.countActiveInvited(wallet),
      lifetimeSol: referral ? Number(referral.lifetimeAccrued) / 1e9 : 0,
      claimableSol: referral ? Number(referral.accrued) / 1e9 : 0,
    };
    return ReferralsPublicSchema.parse(out);
  });

  app.post('/referrals/bind', async (req, reply) => {
    const parsed = BindRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid bind request' });
    }
    const { wallet: walletRaw, code } = parsed.data;

    let wallet: PublicKey;
    try {
      wallet = new PublicKey(walletRaw);
    } catch {
      return reply.code(400).send({ error: 'invalid wallet pubkey' });
    }
    const walletB58 = wallet.toBase58();

    const referrer = walletForCode(db, code);
    // Self-referral and unknown codes bind nothing — but the first-connect row
    // (with the wallet's own code) is still created, so a later valid code can
    // never bind either: first connect is the only binding moment.
    const effectiveReferrer =
      referrer !== null && referrer !== walletB58 ? referrer : null;

    const row = ensureReferralRow(db, walletB58, effectiveReferrer);

    // First-connect vault mirror row (engine columns untouched).
    db.upsertVaultRow(walletB58, vaultPda(wallet).toBase58(), row.referrer);

    return BindResponseSchema.parse({
      bound: row.referrer !== null && row.referrer === effectiveReferrer && row.created,
      code: row.code,
    });
  });
}

// POST /tx/prepare — server composes UNSIGNED transactions; fee payer = owner;
// the server never holds or touches a private key (PRD §7). Composition itself
// is pure (src/anchorIx.ts); this route only gathers context (chain + mirror).
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { poolPda, vaultPda } from '@rexfun/shared';
import {
  associatedTokenAddress,
  composeTx,
  toBase64Unsigned,
  type PrepareParams,
} from '../anchorIx.js';
import type { Chain } from '../chain.js';
import type { Db } from '../db.js';
import { ENV } from '../env.js';
import { PrepareRequestSchema, PrepareResponseSchema } from '../schema.js';

export function registerPrepareRoutes(app: FastifyInstance, db: Db, chain: Chain): void {
  app.post('/tx/prepare', async (req, reply) => {
    // The devnet vault program does not exist on mainnet; composing its ixs
    // there would only produce txs that fail on-chain (and FUND_MODE deposits
    // never use this path). Fail closed instead of serving a dead surface.
    if (ENV.NETWORK === 'mainnet') {
      return reply.code(404).send({ error: 'not available on mainnet' });
    }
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

    let bigintParams: PrepareParams = {
      lamports: params.lamports !== undefined ? BigInt(params.lamports) : undefined,
      sid: params.sid,
      allocation: params.allocation !== undefined ? BigInt(params.allocation) : undefined,
      rexQty: params.rexQty !== undefined ? BigInt(params.rexQty) : undefined,
      minOut: params.minOut !== undefined ? BigInt(params.minOut) : undefined,
    };

    // withdraw_rex: the client sends the TOTAL value to withdraw (lamports);
    // the server sizes the two legs from live chain state — already-converted
    // REX first (direct delivery, no slippage), free-SOL swap for the rest.
    // Raw REX quantities never travel to the client (A9).
    if (kind === 'withdraw_rex') {
      if (!ENV.REX_MINT) {
        return reply.code(400).send({ error: 'REX_MINT not configured' });
      }
      const requested = bigintParams.lamports ?? 0n;
      if (requested <= 0n) {
        return reply.code(400).send({ error: 'missing param: lamports' });
      }
      // Product floor aligned with the engine's RESIDUAL_FLOOR (0.005 SOL):
      // sub-floor swap-leg withdrawals would leave custody invisibly to the
      // §2.4b ledger (audit F2) — and are dust anyway.
      if (requested < 5_000_000n) {
        return reply.code(400).send({ error: 'minimum withdrawal is 0.005 SOL' });
      }
      const rexMint = new PublicKey(ENV.REX_MINT);
      const [held, reserves] = await Promise.all([
        chain.getAtaAmount(associatedTokenAddress(pda, rexMint)),
        chain.getPoolReserves(poolPda(rexMint)),
      ]);
      if (!reserves || reserves.token === 0n) {
        return reply.code(400).send({ error: 'REX pool unavailable' });
      }
      // Marginal price: lamports per raw REX unit = sol_reserve / token_reserve.
      const heldValueLamports = (held * reserves.sol) / reserves.token;
      const rexLegValue = requested < heldValueLamports ? requested : heldValueLamports;
      const rexQty = heldValueLamports > 0n ? (held * rexLegValue) / heldValueLamports : 0n;
      let swapLamports = requested - rexLegValue;
      // A rexQty that floors to 0 with value assigned would 400 confusingly —
      // route the whole request through the swap leg instead.
      if (rexQty === 0n && rexLegValue > 0n) swapLamports = requested;
      // Clamp the swap leg to the vault's LIVE free balance: the UI's max
      // (withdrawableLamports) is up to 60 s stale, and an oversized leg hits
      // ConversionBreaksReserve on-chain EVERY time until the kv refreshes.
      const vaultLive = await chain.getVault(pda);
      if (!vaultLive) {
        return reply.code(400).send({ error: 'vault not found' });
      }
      const earmarkLive =
        vaultLive.account.allocTotal - vaultLive.account.deployedTotal;
      const freeLive =
        vaultLive.lamports - earmarkLive - vaultLive.account.minReserve;
      if (swapLamports > freeLive) swapLamports = freeLive > 0n ? freeLive : 0n;
      // Dust guard: a sub-5000-lamport swap leg can quote 0 tokens and revert
      // the WHOLE tx (rex_got > 0 on-chain). Fold dust away — but never below
      // the REX leg's own floor (a pure-dust request must still error).
      if (swapLamports > 0n && swapLamports < 5_000n) {
        if (rexQty === 0n) {
          return reply.code(400).send({ error: 'amount too small' });
        }
        swapLamports = 0n;
      }
      // cp quote for the swap leg, 1% slippage floor (BUY_SLIPPAGE_BPS).
      const quoted =
        (reserves.token * swapLamports) / (reserves.sol + swapLamports);
      if (swapLamports > 0n && quoted === 0n) {
        if (rexQty === 0n) {
          return reply.code(400).send({ error: 'amount too small' });
        }
        swapLamports = 0n;
      }
      if (rexQty <= 0n && swapLamports <= 0n) {
        return reply.code(400).send({ error: 'nothing withdrawable right now' });
      }
      const minOut = quoted - (quoted * 100n) / 10_000n;
      bigintParams = {
        rexQty: rexQty > 0n ? rexQty : undefined,
        lamports: swapLamports > 0n ? swapLamports : undefined,
        minOut,
      };
    }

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

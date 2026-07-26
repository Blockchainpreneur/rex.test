// WS /stream/:owner — pushes StreamMsg on new completed trades, balance steps,
// and claims ("the app pays you in events"). 1 s sqlite poll with last-id
// cursors; 30 s heartbeat ping. S9: every outbound frame parses through the
// strict StreamMsgSchema — nothing else can leave the socket.
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { PublicKey } from '@solana/web3.js';
import { referralPda, vaultPda } from '@rexfun/shared';
import type { StreamMsg } from '@rexfun/shared';
import type { Chain } from './chain.js';
import type { Db } from './db.js';
import { ENV } from './env.js';
import { StreamMsgSchema } from './schema.js';

const POLL_MS = 1_000;
const HEARTBEAT_MS = 30_000;

function send(socket: WebSocket, msg: StreamMsg): void {
  socket.send(JSON.stringify(StreamMsgSchema.parse(msg)));
}

async function balanceMsg(
  db: Db,
  chain: Chain,
  owner: PublicKey,
): Promise<StreamMsg | null> {
  const onChain = await chain.getVault(vaultPda(owner));
  if (!onChain) return null;
  const v = onChain.account;
  const earmark = v.allocTotal - v.deployedTotal;
  const freeLamports = onChain.lamports - earmark - v.minReserve;
  const row = db.getVaultRow(owner.toBase58());
  const rexCostLamports = BigInt(
    Math.max(0, Math.round(((row?.converted_usd ?? 0) / ENV.SOL_PRICE_USD) * 1e9)),
  );
  return {
    type: 'balance',
    payload: {
      totalBalanceLamports: Number(onChain.lamports + v.deployedTotal + rexCostLamports),
      freeSol: Number(freeLamports > 0n ? freeLamports : 0n) / 1e9,
    },
  };
}

export function registerStream(app: FastifyInstance, db: Db, chain: Chain): void {
  app.get<{ Params: { owner: string } }>(
    '/stream/:owner',
    { websocket: true },
    (socket: WebSocket, req) => {
      let owner: PublicKey;
      try {
        owner = new PublicKey(req.params.owner);
      } catch {
        socket.close(1008, 'invalid owner pubkey');
        return;
      }
      const ownerB58 = owner.toBase58();
      const pdaB58 = vaultPda(owner).toBase58();

      // Only events after connect stream; history is GET /activity's job.
      let lastTradeId = db.maxTradeId();
      let lastClaimId = db.maxClaimId();
      let polling = false;

      const poll = async (): Promise<void> => {
        if (polling || socket.readyState !== socket.OPEN) return;
        polling = true;
        try {
          const trades = db.tradesAfterId(ownerB58, pdaB58, lastTradeId);
          if (trades.length > 0) {
            lastTradeId = trades[trades.length - 1]!.id;
            for (const t of trades) send(socket, { type: 'trade', payload: t });
            // Balance steps at trade close — one consolidated update.
            const bal = await balanceMsg(db, chain, owner);
            if (bal && socket.readyState === socket.OPEN) send(socket, bal);
          }

          const claims = db.claimsAfterId(ownerB58, lastClaimId);
          if (claims.length > 0) {
            lastClaimId = claims[claims.length - 1]!.id;
            const referral = await chain.getReferral(referralPda(owner));
            if (socket.readyState === socket.OPEN) {
              send(socket, {
                type: 'claim',
                payload: { claimableSol: referral ? Number(referral.accrued) / 1e9 : 0 },
              });
            }
          }
        } catch (e) {
          req.log.warn({ err: e }, 'stream poll failed');
        } finally {
          polling = false;
        }
      };

      const pollTimer = setInterval(() => void poll(), POLL_MS);
      const heartbeatTimer = setInterval(() => {
        if (socket.readyState === socket.OPEN) socket.ping();
      }, HEARTBEAT_MS);

      const cleanup = (): void => {
        clearInterval(pollTimer);
        clearInterval(heartbeatTimer);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    },
  );
}

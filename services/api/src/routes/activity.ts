// GET /activity/:owner?cursor — completed round-trips ONLY (PRD §6.3).
// S9 at code level: this file reaches completed trades through the data layer
// exclusively; no other trade-shaped data is reachable from here, and every
// row leaves through the strict TradePublic schema (exitTs required).
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { vaultPda } from '@rexfun/shared';
import type { Db } from '../db.js';
import { ActivityResponseSchema } from '../schema.js';

export function registerActivityRoutes(app: FastifyInstance, db: Db): void {
  app.get<{ Params: { owner: string }; Querystring: { cursor?: string } }>(
    '/activity/:owner',
    async (req, reply) => {
      let owner: PublicKey;
      try {
        owner = new PublicKey(req.params.owner);
      } catch {
        return reply.code(400).send({ error: 'invalid owner pubkey' });
      }
      const rawCursor = req.query.cursor;
      const cursor =
        rawCursor !== undefined && /^\d+$/.test(rawCursor) ? Number(rawCursor) : null;

      const page = db.activityPage(
        owner.toBase58(),
        vaultPda(owner).toBase58(),
        cursor,
        20,
      );
      return ActivityResponseSchema.parse(page);
    },
  );
}

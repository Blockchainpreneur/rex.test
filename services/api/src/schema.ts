// S9 ENFORCEMENT LAYER (PRD §7, A9, §10.6 S9).
// Every response leaves the process only after parsing through one of these
// STRICT schemas. `.strict()` rejects any unknown key, so mint-level open-
// position data (qty, wac, positions, openPositions, …) and REX data (rex,
// rexAta, rexBalance, converted_usd, …) are UNREPRESENTABLE at the boundary —
// an accidental leak throws server-side instead of shipping bytes.
// Shapes mirror INTERFACES §6 / @rexfun/shared types exactly.
import { z } from 'zod';
import type {
  ReferralsPublic,
  StrategyPublic,
  StreamMsg,
  TradePublic,
  VaultPublic,
} from '@rexfun/shared';

export const TradePublicSchema = z
  .object({
    id: z.number(),
    mint: z.string(),
    symbol: z.string(),
    strategyName: z.string(),
    entryTs: z.number(),
    exitTs: z.number(), // REQUIRED — an open row is unrepresentable
    durationS: z.number(),
    pnlPct: z.number(),
    sizeSol: z.number(),
    matchedMs: z.number(),
    sigEntry: z.string(),
    sigExit: z.string(),
  })
  .strict();

export const StrategyPublicSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    leaderId: z.number().optional(),
    riskBand: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    roi7d: z.number(),
    winRate: z.number(),
    capacityPct: z.number(),
    active: z.boolean(),
    accepting: z.boolean(),
    spark: z.array(z.number()),
    spark30: z.array(z.number()),
    lastTrades: z.array(TradePublicSchema),
  })
  .strict();

export const StrategiesResponseSchema = z.array(StrategyPublicSchema);

export const VaultPublicSchema = z
  .object({
    exists: z.boolean(),
    owner: z.string(),
    pda: z.string(),
    freeSol: z.number(),
    allocBySid: z.record(z.string(), z.number()),
    deployedBySid: z.record(z.string(), z.number()), // aggregate lamports only (A9)
    lossCarryBySid: z.record(z.string(), z.number()),
    realizedPnlSol: z.number(),
    totalBalanceLamports: z.number(), // free + open basis + REX at cost — single opaque number
    withdrawableLamports: z.number(), // free SOL + converted value (aggregate lamports)
    claimableSol: z.number(),
    referredBy: z.boolean(),
  })
  .strict();

export const ActivityResponseSchema = z
  .object({
    items: z.array(TradePublicSchema),
    nextCursor: z.number().nullable(),
  })
  .strict();

export const ReferralsPublicSchema = z
  .object({
    code: z.string(),
    url: z.string(),
    invited: z.number(),
    active: z.number(),
    lifetimeSol: z.number(),
    claimableSol: z.number(),
  })
  .strict();

export const BindResponseSchema = z
  .object({
    bound: z.boolean(),
    code: z.string(),
  })
  .strict();

export const PrepareResponseSchema = z
  .object({
    txBase64: z.string(),
    blockhash: z.string(),
    lastValidBlockHeight: z.number(),
  })
  .strict();

export const StreamMsgSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('trade'), payload: TradePublicSchema }).strict(),
  z
    .object({
      type: z.literal('balance'),
      payload: z
        .object({ totalBalanceLamports: z.number(), freeSol: z.number() })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('claim'),
      payload: z.object({ claimableSol: z.number() }).strict(),
    })
    .strict(),
]);

// ── request schemas ──────────────────────────────────────────────────────────

export const BindRequestSchema = z
  .object({
    wallet: z.string().min(32).max(44),
    code: z.string().min(8).max(12),
  })
  .strict();

const lamportsField = z.number().int().positive();

export const PrepareRequestSchema = z
  .object({
    kind: z.enum([
      'deposit_init',
      'withdraw',
      'withdraw_with_unwind',
      'withdraw_rex',
      'subscribe',
      'set_allocation',
      'unsubscribe',
      'claim',
    ]),
    owner: z.string().min(32).max(44),
    params: z
      .object({
        lamports: lamportsField.optional(),
        sid: z.number().int().nonnegative().optional(),
        allocation: lamportsField.optional(),
        rexQty: z.number().int().positive().optional(),
        minOut: z.number().int().nonnegative().optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export type PrepareRequest = z.infer<typeof PrepareRequestSchema>;

// Compile-time lockstep with @rexfun/shared (drift = type error here).
type AssertExtends<A extends B, B> = A;
type _T1 = AssertExtends<z.infer<typeof TradePublicSchema>, TradePublic>;
type _T2 = AssertExtends<z.infer<typeof StrategyPublicSchema>, StrategyPublic>;
type _T3 = AssertExtends<z.infer<typeof VaultPublicSchema>, VaultPublic>;
type _T4 = AssertExtends<z.infer<typeof ReferralsPublicSchema>, ReferralsPublic>;
type _T5 = AssertExtends<z.infer<typeof StreamMsgSchema>, StreamMsg>;

// PRD-MAINNET §6.1 — custodial fund API surface (mainnet product).
//
// REX-data note (documented precedence): the devnet CLAUDE.md rule bans REX
// data on API surfaces to hide the VAULT strategy's internals. PRD-MAINNET
// §6.1 EXPLICITLY mandates the opposite for the mainnet fund product: "dos
// balances separados 'Trading' y '$REX', nunca PnL combinado — no opcional",
// and PRD-MAINNET wins for the mainnet product. Scope of the override is
// exactly this: a user's OWN aggregate REX balance. Mint-level positions,
// other users' data, leader addresses and treasury internals stay banned.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { FundLedger } from './shares.js';
import { sharesOf, unitsOf, navPerShare } from './shares.js';
import { REX_BASE } from './types.js';
import type { FundStore } from './store.js';
import { depositCapUsd } from './twap.js';

export interface FundRouteDeps {
  store: FundStore;
  ledger: FundLedger;
  nowMs(): number;
  /** HD deposit address for a user's allocated index (hd.ts + master seed). */
  depositAddressFor(depositIndex: number): string;
  /** Latest fund equity in USD (HL snapshot, cached by the operator). */
  fundEquityUsd(): number;
  /** Latest REX TWAP-30min price in USD (display valuation, never spot). */
  rexPriceUsd(): number;
  /** Current SOL-side pool reserve in USD (drives the §5 deposit cap). */
  poolReserveUsd(): number;
  /** The effective §5 deposit cap — the SAME value onDeposit enforces. Never 0
   *  (floored by a default) so the UI never shows "max deposit $0" / blocks. */
  effectiveDepositCapUsd?(): number;
  /** Lazily refresh the REX price / fund equity + pool-reserve cache before a
   *  read so the valuation/cap is fresh (freshness-gated, non-throwing). */
  ensureFreshMarket?(): Promise<void>;
  /** The minimum accepted deposit — the SAME value onDeposit enforces (below
   *  it the deposit parks in ALERT). Surfaced so the UI can block the send. */
  minDepositLamports?: bigint;
  /** Enqueue a full withdrawal; returns the withdrawal id. */
  requestWithdraw(userId: string): string;
  /** Live copy-strategy state (fund's OWN aggregate positions + recent fills,
   *  operator-cached). Absent/null ⇒ the HL feed is unavailable. */
  strategyLive?(): Promise<StrategyLive | null>;
}

// §6.1 v2 (user directive 2026-08-12) — the ONE copy strategy, real-time.
// Aggregate fund data only; leader addresses NEVER leave the box.
export interface StrategyLive {
  equityUsd: number;
  positions: Array<{
    coin: string;
    side: 'long' | 'short';
    size: number;
    entryPx: number;
    markPx: number;
    unrealizedUsd: number;
  }>;
  fills: Array<{ coin: string; side: 'buy' | 'sell'; size: number; px: number; timeMs: number }>;
}

const WalletParam = z.object({ wallet: z.string().min(32).max(64) });

export function registerFundRoutes(app: FastifyInstance, deps: FundRouteDeps): void {
  // Deposit address (creates the user row + HD index on first touch).
  app.get('/fund/address/:wallet', async (req, reply) => {
    const p = WalletParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad wallet' });
    const user = deps.store.ensureUser(p.data.wallet, deps.nowMs());
    // §7.2 — park a referral code the invitee arrived with (?ref=CODE from the
    // /r/<code> link). Binding is ATTEMPTED at first funding, not here. Ignore
    // if already bound or self-referral.
    const ref = (req.query as { ref?: string } | undefined)?.ref;
    if (ref && !user.referrer_user_id && !user.funded_at_ms) {
      deps.store.setPendingReferral(user.user_id, ref);
    }
    let address = user.deposit_address;
    if (!address) {
      address = deps.depositAddressFor(user.deposit_index);
      deps.store.setDepositAddress(user.user_id, address);
    }
    // Refresh the pool-reserve cache on-demand so the §5 cap is NEVER the
    // cold-start / 5-min-stale zero that shows "max deposit 0" and hard-blocks
    // funding. Best-effort (non-throwing in the operator).
    await deps.ensureFreshMarket?.();
    // Single source of truth (operator effectiveCapUsd): override → reserve cap
    // → non-zero default floor. Falls back to the reserve calc only if the dep
    // isn't wired (older test harnesses).
    const depositCap = Math.floor(
      deps.effectiveDepositCapUsd?.() ?? depositCapUsd(deps.poolReserveUsd()),
    );
    return {
      depositAddress: address,
      // USDC deposits are detected but not yet swept→REX (they'd strand on the
      // HD ATA), so we do NOT advertise USDC until that leg is wired (S5).
      accepts: ['SOL'],
      depositCapUsd: depositCap,
      minDepositSol: Number(deps.minDepositLamports ?? 8_000_000n) / 1e9,
    };
  });

  // §6.1 dual balances — separate, never combined.
  app.get('/fund/balances/:wallet', async (req, reply) => {
    const p = WalletParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad wallet' });
    const user = deps.store.getUser(p.data.wallet);
    if (!user) return { tradingUsd: 0, rexUnits: '0', rexAmount: 0, rexUsd: 0, bufferedUsd: 0, pendingDeposits: 0 };
    // Refresh the price/equity cache on-demand so the reading is exact, not a
    // 5-minute-stale or cold-start-zero valuation. Best-effort (never throws).
    await deps.ensureFreshMarket?.();
    const acct = deps.ledger.user(user.user_id);
    const nav = navPerShare(deps.fundEquityUsd(), deps.ledger.totalShares);
    const units = unitsOf(acct);
    const rexAmount = Number(units) / Number(REX_BASE);
    // A deposit is "in flight" while its REX leg hasn't settled/alerted OR (in
    // trade mode) its trade leg hasn't gone live/alerted. In REX-only mode the
    // trade leg stays PENDING_SOL_CONFIRM forever, so keying "pending" on the
    // trade leg alone counted every SETTLED REX-only deposit as pending for
    // life (H1). Key on the REX leg not being terminal, AND the trade leg still
    // actively bridging (not the untouched PENDING placeholder).
    const pending = deps.store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM deposits WHERE user_id = ?
           AND (
             rex_leg NOT IN ('REX_SETTLED','ALERT')
             OR trade_leg IN ('SWAPPING_USDC','BRIDGING_CCTP','ARB_RECEIVED','HL_DEPOSIT_SENT','HL_CREDITED')
           )`,
      )
      .get(user.user_id) as { n: number };
    return {
      tradingUsd: sharesOf(acct) * nav,
      rexUnits: units.toString(),
      // The user's REAL $REX token quantity (6-dec) — what lands in Phantom on
      // withdraw. Surfaced so the reading holds even if the USD price feed is
      // momentarily unavailable (the user thinks in REX, not USD).
      rexAmount,
      rexUsd: rexAmount * deps.rexPriceUsd(),
      // Sub-$5 trade halves wait in the deposit buffer until the HL minimum —
      // still the user's money and MUST be visible (an invisible buffer read
      // as "half my deposit vanished", live 2026-08-12).
      bufferedUsd:
        (deps.store.db.prepare('SELECT usdc FROM deposit_buffer WHERE user_id = ?').get(user.user_id) as
          | { usdc: number }
          | undefined)?.usdc ?? 0,
      pendingDeposits: pending.n,
    };
  });

  // §6.1 v2 — the single live copy strategy: the fund's own aggregate
  // positions + recent fills. Copy is ALWAYS ON server-side (the mirror pass
  // runs on every funded deposit) — `autopilot: true` is a statement of fact,
  // there is no activation step anywhere. Degrades honestly (`live: false`)
  // when the HL feed is unreachable instead of rendering fake zeros.
  app.get('/fund/strategy', async (_req, reply) => {
    const state = deps.strategyLive ? await deps.strategyLive().catch(() => null) : null;
    const body = {
      name: 'REX Quant Copy',
      autopilot: true,
      live: state !== null,
      equityUsd: state?.equityUsd ?? 0,
      positions: state?.positions ?? [],
      fills: state?.fills ?? [],
    };
    // Redaction guard (hard rule: leader addresses never leave the box) — an
    // EVM address anywhere in the payload fails the whole response.
    if (/0x[0-9a-fA-F]{40}/.test(JSON.stringify(body))) {
      return reply.code(500).send({ error: 'redaction violation' });
    }
    return body;
  });

  // Deposit pipeline status (per-leg FSM timeline for the UI).
  app.get('/fund/deposits/:wallet', async (req, reply) => {
    const p = WalletParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad wallet' });
    const rows = deps.store.db
      .prepare(
        'SELECT tx_signature, mint, amount_raw, trade_leg, rex_leg, block_time_ms FROM deposits WHERE user_id = ? ORDER BY block_time_ms DESC LIMIT 20',
      )
      .all(p.data.wallet) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sig: r.tx_signature,
      mint: r.mint,
      amountRaw: r.amount_raw,
      tradeLeg: r.trade_leg,
      rexLeg: r.rex_leg,
      at: r.block_time_ms,
    }));
  });

  // Full withdrawal request → queued id (strictly sequential §4.1).
  app.post('/fund/withdraw/:wallet', async (req, reply) => {
    const p = WalletParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad wallet' });
    const user = deps.store.getUser(p.data.wallet);
    if (!user) return reply.code(404).send({ error: 'no account' });
    const acct = deps.ledger.user(user.user_id);
    if (sharesOf(acct) <= 0 && unitsOf(acct) <= 0n) {
      return reply.code(400).send({ error: 'nothing withdrawable right now' });
    }
    return { withdrawalId: deps.requestWithdraw(user.user_id) };
  });

  app.get('/fund/withdrawals/:wallet', async (req, reply) => {
    const p = WalletParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad wallet' });
    return deps.store.db
      .prepare(
        'SELECT id, state, amount_usd, created_at_ms FROM withdrawals WHERE user_id = ? ORDER BY seq DESC LIMIT 10',
      )
      .all(p.data.wallet);
  });
}

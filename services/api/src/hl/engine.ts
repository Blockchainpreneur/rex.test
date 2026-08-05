// Hyperliquid strategy pool + copy engine (PRD §2.4b — user directive
// 2026-08-03). The USDC half of every deposit (FUND_SPLIT_HL of cum_net_usd)
// credits a per-owner pool that copies ALL leader wallets with ONE shared
// balance: every copy draws margin from the same pool. Mirroring is
// equity-proportional (pool cash / leader account value). Position-reducing
// fills ALWAYS mirror (same invariant as Solana sells); position-increasing
// fills are margin-gated and scale down to whatever free margin remains.
//
// Paper-mode boundary (devnet): the pool ledger is server-side sqlite over
// LIVE Hyperliquid leader fills + marks; the actual SOL→USDC bridge is the
// mainnet milestone. Leader addresses stay SERVER-SIDE ONLY — the /hl
// endpoint serves aggregates (no coins, no addresses) and re-checks redaction.
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';
import { FUND_SPLIT_HL } from '@rexfun/shared';
import { hlInfo, loadLeadersConfig, type LeaderCfg } from '../routes/leaders.js';

const PASS_MS = 20_000;
const MIN_CREDIT_USD = 1; // below $1 nothing credits (mirrors §2.4 REX rule)
const MIN_MIRROR_NOTIONAL_USD = 0.5; // dust floor per mirrored fill

/* ── pure core (exported for tests) ─────────────────────────────────────── */

export interface Pos {
  szi: number; // signed size (+long / −short)
  entryPx: number; // weighted average entry
}

export interface MirrorResult {
  pos: Pos;
  realized: number; // USDC realized on the reducing part
  executedSz: number; // signed size actually mirrored (0 = skipped)
}

/** Signed USDC delta so the pool tracks split × cumulative net deposits.
 *  Positive credits new deposits; NEGATIVE debits after net withdrawals so a
 *  user who pulls the SOL side never keeps phantom USDC marking PnL.
 *  |delta| < $1 is hysteresis (mirrors the §2.4 REX rule). */
export function creditDelta(cumNetUsd: number, creditedUsd: number, split = FUND_SPLIT_HL): number {
  const delta = cumNetUsd * split - creditedUsd;
  return Math.abs(delta) >= MIN_CREDIT_USD ? delta : 0;
}

/** Mirror one signed fill into a position under shared-balance margin rules.
 *  Reduces always execute; increases scale down to the free margin. */
export function applyMirror(pos: Pos, signedSz: number, px: number, freeMargin: number): MirrorResult {
  if (signedSz === 0 || px <= 0) return { pos, realized: 0, executedSz: 0 };
  const sameDir = pos.szi === 0 || Math.sign(pos.szi) === Math.sign(signedSz);

  if (sameDir) {
    // increase — gated by free margin (margin model: entry notional locked)
    const maxSz = Math.max(0, freeMargin) / px;
    const exec = Math.sign(signedSz) * Math.min(Math.abs(signedSz), maxSz);
    if (Math.abs(exec) * px < MIN_MIRROR_NOTIONAL_USD) return { pos, realized: 0, executedSz: 0 };
    const absNew = Math.abs(pos.szi) + Math.abs(exec);
    const entryPx = (Math.abs(pos.szi) * pos.entryPx + Math.abs(exec) * px) / absNew;
    return { pos: { szi: pos.szi + exec, entryPx }, realized: 0, executedSz: exec };
  }

  // reduce — ALWAYS mirrors (never margin-gated, never skipped)
  const closeSz = Math.min(Math.abs(signedSz), Math.abs(pos.szi));
  const realized = (px - pos.entryPx) * closeSz * Math.sign(pos.szi);
  const remaining = Math.abs(signedSz) - closeSz;
  let next: Pos = {
    szi: pos.szi + Math.sign(signedSz) * closeSz,
    entryPx: pos.entryPx,
  };
  let executed = Math.sign(signedSz) * closeSz;
  if (Math.abs(next.szi) < 1e-12) next = { szi: 0, entryPx: 0 };
  if (remaining > 0) {
    // flip: the freed margin plus free balance funds the new direction
    const freed = closeSz * pos.entryPx;
    const flip = applyMirror(next, Math.sign(signedSz) * remaining, px, freeMargin + freed);
    next = flip.pos;
    executed += flip.executedSz;
  }
  return { pos: next, realized, executedSz: executed };
}

export interface MarkedPool {
  usdcFree: number;
  equityUsd: number;
  realizedUsd: number;
  unrealizedUsd: number;
  perLeader: { leaderId: number; openNotionalUsd: number; unrealizedUsd: number; copies: number }[];
}

export function markPool(
  usdc: number,
  realizedUsd: number,
  positions: { leader_id: number; coin: string; szi: number; entry_px: number; copies: number }[],
  mids: Record<string, number>,
): MarkedPool {
  const byLeader = new Map<number, { openNotionalUsd: number; unrealizedUsd: number; copies: number }>();
  let locked = 0;
  let upnl = 0;
  for (const p of positions) {
    const mid = mids[p.coin] ?? p.entry_px; // no mark → carry at entry
    const u = (mid - p.entry_px) * p.szi;
    const notional = Math.abs(p.szi) * p.entry_px;
    locked += notional;
    upnl += u;
    const agg = byLeader.get(p.leader_id) ?? { openNotionalUsd: 0, unrealizedUsd: 0, copies: 0 };
    agg.openNotionalUsd += notional;
    agg.unrealizedUsd += u;
    agg.copies += p.copies;
    byLeader.set(p.leader_id, agg);
  }
  return {
    usdcFree: Math.max(0, usdc - locked),
    equityUsd: usdc + upnl,
    realizedUsd,
    unrealizedUsd: upnl,
    perLeader: [...byLeader.entries()]
      .map(([leaderId, v]) => ({ leaderId, ...v }))
      .sort((a, b) => a.leaderId - b.leaderId),
  };
}

/* ── storage ────────────────────────────────────────────────────────────── */

export class HlStore {
  constructor(private readonly raw: Database.Database) {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS hl_pool(
        owner TEXT PRIMARY KEY, usdc REAL NOT NULL DEFAULT 0,
        credited_usd REAL NOT NULL DEFAULT 0, realized_usd REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS hl_positions(
        owner TEXT NOT NULL, leader_id INTEGER NOT NULL, coin TEXT NOT NULL,
        szi REAL NOT NULL, entry_px REAL NOT NULL, copies INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner, leader_id, coin));
      CREATE TABLE IF NOT EXISTS hl_cursor(leader_id INTEGER PRIMARY KEY, last_time INTEGER NOT NULL);
    `);
  }

  creditPools(vaults: { owner: string; cum_net_usd: number }[]): void {
    const get = this.raw.prepare('SELECT credited_usd FROM hl_pool WHERE owner=?');
    // usdc clamps at 0 on debits (cash already deployed stays as positions);
    // credited_usd tracks the signed target so reconciliation is exact.
    const ins = this.raw.prepare(
      'INSERT INTO hl_pool(owner, usdc, credited_usd) VALUES(?,MAX(0,?),?) ' +
        'ON CONFLICT(owner) DO UPDATE SET usdc=MAX(0, usdc + ?), credited_usd=credited_usd + ?',
    );
    for (const v of vaults) {
      const credited = (get.get(v.owner) as { credited_usd: number } | undefined)?.credited_usd ?? 0;
      const delta = creditDelta(v.cum_net_usd, credited);
      if (delta !== 0) ins.run(v.owner, delta, delta, delta, delta);
    }
  }

  pools(): { owner: string; usdc: number; realized_usd: number }[] {
    return this.raw
      .prepare('SELECT owner, usdc, realized_usd FROM hl_pool WHERE usdc > 0 OR credited_usd > 0')
      .all() as { owner: string; usdc: number; realized_usd: number }[];
  }

  pool(owner: string): { usdc: number; credited_usd: number; realized_usd: number } | undefined {
    return this.raw.prepare('SELECT usdc, credited_usd, realized_usd FROM hl_pool WHERE owner=?').get(owner) as
      | { usdc: number; credited_usd: number; realized_usd: number }
      | undefined;
  }

  positions(owner: string): { leader_id: number; coin: string; szi: number; entry_px: number; copies: number }[] {
    return this.raw
      .prepare('SELECT leader_id, coin, szi, entry_px, copies FROM hl_positions WHERE owner=? AND szi != 0')
      .all(owner) as { leader_id: number; coin: string; szi: number; entry_px: number; copies: number }[];
  }

  lockedMargin(owner: string): number {
    const r = this.raw
      .prepare('SELECT COALESCE(SUM(ABS(szi)*entry_px),0) AS m FROM hl_positions WHERE owner=?')
      .get(owner) as { m: number };
    return r.m;
  }

  position(owner: string, leaderId: number, coin: string): Pos & { copies: number } {
    const r = this.raw
      .prepare('SELECT szi, entry_px, copies FROM hl_positions WHERE owner=? AND leader_id=? AND coin=?')
      .get(owner, leaderId, coin) as { szi: number; entry_px: number; copies: number } | undefined;
    return r ? { szi: r.szi, entryPx: r.entry_px, copies: r.copies } : { szi: 0, entryPx: 0, copies: 0 };
  }

  savePosition(owner: string, leaderId: number, coin: string, pos: Pos, copies: number, realized: number): void {
    this.raw
      .prepare(
        'INSERT INTO hl_positions(owner, leader_id, coin, szi, entry_px, copies) VALUES(?,?,?,?,?,?) ' +
          'ON CONFLICT(owner, leader_id, coin) DO UPDATE SET szi=excluded.szi, entry_px=excluded.entry_px, copies=excluded.copies',
      )
      .run(owner, leaderId, coin, pos.szi, pos.entryPx, copies);
    if (realized !== 0) {
      this.raw
        .prepare('UPDATE hl_pool SET usdc = usdc + ?, realized_usd = realized_usd + ? WHERE owner=?')
        .run(realized, realized, owner);
    }
  }

  cursor(leaderId: number): number | undefined {
    return (this.raw.prepare('SELECT last_time FROM hl_cursor WHERE leader_id=?').get(leaderId) as
      | { last_time: number }
      | undefined)?.last_time;
  }

  setCursor(leaderId: number, t: number): void {
    this.raw
      .prepare('INSERT INTO hl_cursor(leader_id, last_time) VALUES(?,?) ON CONFLICT(leader_id) DO UPDATE SET last_time=excluded.last_time')
      .run(leaderId, t);
  }

  vaultsCumNet(): { owner: string; cum_net_usd: number }[] {
    // Union with already-credited pools so a vault whose cum_net dropped to 0
    // (net withdrawal) still reconciles DOWN instead of keeping phantom USDC.
    return this.raw
      .prepare(
        'SELECT owner, cum_net_usd FROM vaults WHERE cum_net_usd > 0 ' +
          'UNION SELECT p.owner, COALESCE((SELECT cum_net_usd FROM vaults v WHERE v.owner=p.owner), 0) ' +
          'FROM hl_pool p WHERE p.credited_usd > 0',
      )
      .all() as { owner: string; cum_net_usd: number }[];
  }
}

/* ── live mirror loop ───────────────────────────────────────────────────── */

interface HlFill {
  time: number;
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
}

async function leaderEquity(address: string): Promise<number> {
  const st = (await hlInfo({ type: 'clearinghouseState', user: address })) as {
    marginSummary?: { accountValue?: string };
  };
  return Number(st?.marginSummary?.accountValue ?? 0);
}

async function passOnce(store: HlStore, leaders: LeaderCfg[]): Promise<void> {
  // 1) credit the USDC half of any new deposits
  store.creditPools(store.vaultsCumNet());
  const pools = store.pools();

  // 2) mirror new leader fills into every funded pool (shared balance)
  for (const cfg of leaders) {
    try {
      const cur = store.cursor(cfg.id);
      if (cur === undefined) {
        // first sighting: copies start NOW — never replay history into pools
        store.setCursor(cfg.id, Date.now());
        continue;
      }
      const [equity, fills] = await Promise.all([
        leaderEquity(cfg.address),
        hlInfo({ type: 'userFills', user: cfg.address }) as Promise<HlFill[]>,
      ]);
      if (!Array.isArray(fills) || equity <= 0) continue;
      const fresh = fills.filter((f) => f.time > cur && !f.coin.startsWith('@')).sort((a, b) => a.time - b.time);
      let maxT = cur;
      for (const f of fresh) {
        maxT = Math.max(maxT, f.time);
        const px = Number(f.px);
        const sz = Number(f.sz);
        if (!(px > 0) || !(sz > 0)) continue;
        const coin = f.coin.replace(/^[^:]*:/, '');
        for (const p of pools) {
          const ratio = p.usdc > 0 ? p.usdc / equity : 0;
          if (ratio <= 0) continue;
          const signed = (f.side === 'B' ? 1 : -1) * sz * ratio;
          const cur2 = store.position(p.owner, cfg.id, coin);
          const free = p.usdc - store.lockedMargin(p.owner);
          const r = applyMirror({ szi: cur2.szi, entryPx: cur2.entryPx }, signed, px, free);
          if (r.executedSz === 0 && r.realized === 0) continue;
          store.savePosition(p.owner, cfg.id, coin, r.pos, cur2.copies + 1, r.realized);
          if (r.realized !== 0) p.usdc += r.realized; // keep in-loop cash coherent
        }
      }
      if (maxT > cur) store.setCursor(cfg.id, maxT);
    } catch {
      // upstream hiccup on this leader — next pass retries from the cursor
    }
  }
}

export function startHlMirror(raw: Database.Database): void {
  const store = new HlStore(raw);
  const leaders = loadLeadersConfig();
  if (leaders.length === 0) return;
  // Re-entrancy guard: a pass slower than PASS_MS (HL latency × leaders) must
  // never overlap the next one — overlapping passes read the same cursor and
  // double-apply every fresh fill into the pools.
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void passOnce(store, leaders)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  tick();
  setInterval(tick, PASS_MS).unref();
}

/* ── route ──────────────────────────────────────────────────────────────── */

const HlPoolSchema = z
  .object({
    funded: z.boolean(),
    usdcFree: z.number(),
    equityUsd: z.number(),
    /** USD credited into the pool from deposits (§2.4b) — the SOL backing
     *  this figure still sits in the vault on devnet, so the UI must not
     *  count it twice. Aggregate only. */
    creditedUsd: z.number(),
    realizedUsd: z.number(),
    unrealizedUsd: z.number(),
    perLeader: z
      .array(
        z
          .object({
            leaderId: z.number(),
            openNotionalUsd: z.number(),
            unrealizedUsd: z.number(),
            copies: z.number(),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();

let midsCache: { at: number; mids: Record<string, number> } | null = null;
async function allMids(): Promise<Record<string, number>> {
  if (midsCache && Date.now() - midsCache.at < 10_000) return midsCache.mids;
  const raw = (await hlInfo({ type: 'allMids' })) as Record<string, string>;
  const mids: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw ?? {})) mids[k] = Number(v);
  midsCache = { at: Date.now(), mids };
  return mids;
}

export function registerHlRoutes(app: FastifyInstance, raw: Database.Database): void {
  const store = new HlStore(raw);
  const leaders = loadLeadersConfig();

  app.get<{ Params: { owner: string } }>('/hl/:owner', async (req, reply) => {
    const owner = req.params.owner;
    try {
      new PublicKey(owner); // same 400 guard as every other owner route
    } catch {
      return reply.code(400).send({ error: 'invalid owner' });
    }
    const pool = store.pool(owner);
    if (!pool) {
      return HlPoolSchema.parse({
        funded: false,
        usdcFree: 0,
        equityUsd: 0,
        creditedUsd: 0,
        realizedUsd: 0,
        unrealizedUsd: 0,
        perLeader: [],
      });
    }
    let mids: Record<string, number> = {};
    try {
      mids = await allMids();
    } catch {
      // no marks — positions carry at entry
    }
    const marked = markPool(pool.usdc, pool.realized_usd, store.positions(owner), mids);
    const out = HlPoolSchema.parse({ funded: true, creditedUsd: pool.credited_usd, ...marked });
    // redaction guard: aggregates only — a leader address must never appear
    const rawJson = JSON.stringify(out).toLowerCase();
    for (const l of leaders) {
      if (rawJson.includes(l.address.toLowerCase())) {
        return reply.code(500).send({ error: 'redaction violation' });
      }
    }
    return out;
  });
}

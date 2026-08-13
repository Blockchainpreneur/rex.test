// Single data layer. One RW better-sqlite3 connection; the API WRITES ONLY the
// tables it owns per the service contract: referrals, claims, vaults (upsert on
// first-connect). Engine-owned tables (fills, completed_trades, subscriptions,
// strategies, strategy_metrics_daily, events) are read-only here — no INSERT/
// UPDATE/DELETE statement below touches them.
// S9: this module contains NO statement over server-only tables — open-position
// mirrors and REX conversion logs are not referenced anywhere in this service.
import Database from 'better-sqlite3';
import type { TradePublic } from '@rexfun/shared';

export interface StrategyRow {
  id: number;
  leader: string;
  name: string;
  risk_band: number;
  max_aum: number;
  current_aum: number;
  active: number;
  accepting: number;
}

export interface MetricsRow {
  roi_7d: number | null;
  win_rate: number | null;
}

export interface SubscriptionRow {
  vault: string;
  sid: number;
  allocation: number;
  deployed: number;
  loss_carry: number;
  active: number;
  exit_requested: number;
}

export interface VaultRow {
  owner: string;
  pda: string;
  referrer: string | null;
  converted_usd: number;
  cum_net_usd: number;
  created_at: number;
}

export interface ReferralRow {
  wallet: string;
  referrer: string | null;
  code: string;
  bound_at: number;
}

export interface ClaimRow {
  id: number;
  referrer: string;
  amount: number;
  sig: string | null;
  ts: number;
}

interface CompletedTradeRow {
  id: number;
  vault: string;
  sid: number;
  mint: string;
  symbol: string;
  entry_ts: number;
  exit_ts: number;
  duration_s: number;
  size_sol: number;
  pnl_pct: number;
  pnl_sol: number;
  matched_ms: number;
  sig_entry: string;
  sig_exit: string;
  strategy_name: string | null;
}

const DAY_S = 86_400;

/** Engine-owned tables may not exist yet on a fresh boot — read as empty. */
function safeRead<T>(fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Error && /no such table/.test(e.message)) return fallback;
    throw e;
  }
}

export class Db {
  readonly raw: Database.Database;
  /** sid → display name from the strategies registry (display join only —
   *  keeps trade rows coherent with the renamed strategy cards). */
  private displayNames = new Map<number, string>();

  constructor(dbPath: string) {
    this.raw = new Database(dbPath);
    this.raw.pragma('journal_mode = WAL');
    this.raw.pragma('busy_timeout = 5000');
    this.ensureOwnedTables();
  }

  /** Tables the API owns (idempotent; schema verbatim from INTERFACES §5). */
  private ensureOwnedTables(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS vaults(
        owner TEXT PRIMARY KEY, pda TEXT, referrer TEXT,
        converted_usd REAL DEFAULT 0, cum_net_usd REAL DEFAULT 0, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS referrals(
        wallet TEXT PRIMARY KEY, referrer TEXT, code TEXT UNIQUE, bound_at INTEGER);
      CREATE TABLE IF NOT EXISTS claims(
        id INTEGER PRIMARY KEY AUTOINCREMENT, referrer TEXT, amount INTEGER, sig TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer);
      CREATE INDEX IF NOT EXISTS idx_claims_referrer ON claims(referrer, id);
    `);
  }

  // ── strategies (read-only) ─────────────────────────────────────────────────

  listStrategies(): StrategyRow[] {
    return safeRead([] as StrategyRow[], () =>
      this.raw.prepare('SELECT * FROM strategies ORDER BY id').all() as StrategyRow[],
    );
  }

  latestMetrics(sid: number): MetricsRow {
    const row = safeRead<MetricsRow | undefined>(undefined, () =>
      this.raw
        .prepare(
          'SELECT roi_7d, win_rate FROM strategy_metrics_daily WHERE sid = ? ORDER BY day DESC LIMIT 1',
        )
        .get(sid) as MetricsRow | undefined,
    );
    return row ?? { roi_7d: null, win_rate: null };
  }

  // ── completed trades (read-only; the ONLY trade surface — closed round-trips)

  setDisplayNames(names: Map<number, string>): void {
    this.displayNames = names;
  }

  private mapTrade(r: CompletedTradeRow): TradePublic {
    return {
      id: r.id,
      mint: r.mint,
      symbol: r.symbol,
      strategyName: this.displayNames.get(r.sid) ?? r.strategy_name ?? `Strategy ${r.sid}`,
      entryTs: r.entry_ts,
      exitTs: r.exit_ts,
      durationS: r.duration_s,
      pnlPct: r.pnl_pct,
      sizeSol: r.size_sol,
      matchedMs: r.matched_ms,
      sigEntry: r.sig_entry,
      sigExit: r.sig_exit,
    };
  }

  lastTradesForStrategy(sid: number, limit = 10): TradePublic[] {
    const rows = safeRead([] as CompletedTradeRow[], () =>
      this.raw
        .prepare(
          `SELECT ct.*, s.name AS strategy_name FROM completed_trades ct
           LEFT JOIN strategies s ON s.id = ct.sid
           WHERE ct.sid = ? ORDER BY ct.id DESC LIMIT ?`,
        )
        .all(sid, limit) as CompletedTradeRow[],
    );
    return rows.map((r) => this.mapTrade(r));
  }

  /** N-day realized equity series (SOL, one point/day, cumulative over window). */
  sparkForStrategy(sid: number, nowTs = Math.floor(Date.now() / 1000), days = 7): number[] {
    const from = nowTs - days * DAY_S;
    const rows = safeRead([] as Array<{ day_epoch: number; pnl: number }>, () =>
      this.raw
        .prepare(
          `SELECT CAST(exit_ts / ${DAY_S} AS INTEGER) AS day_epoch, SUM(pnl_sol) AS pnl
           FROM completed_trades WHERE sid = ? AND exit_ts > ? GROUP BY day_epoch`,
        )
        .all(sid, from) as Array<{ day_epoch: number; pnl: number }>,
    );
    const byDay = new Map(rows.map((r) => [r.day_epoch, r.pnl]));
    const todayEpoch = Math.floor(nowTs / DAY_S);
    const spark: number[] = [];
    let equity = 0;
    for (let d = todayEpoch - (days - 1); d <= todayEpoch; d++) {
      equity += (byDay.get(d) ?? 0) / 1e9;
      spark.push(equity);
    }
    return spark;
  }

  activityPage(
    owner: string,
    pda: string,
    cursor: number | null,
    limit = 20,
  ): { items: TradePublic[]; nextCursor: number | null } {
    const rows = safeRead([] as CompletedTradeRow[], () =>
      this.raw
        .prepare(
          `SELECT ct.*, s.name AS strategy_name FROM completed_trades ct
           LEFT JOIN strategies s ON s.id = ct.sid
           WHERE ct.vault IN (?, ?) AND (? IS NULL OR ct.id < ?)
           ORDER BY ct.id DESC LIMIT ?`,
        )
        .all(owner, pda, cursor, cursor, limit + 1) as CompletedTradeRow[],
    );
    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? (page[page.length - 1]?.id ?? null) : null;
    return { items: page.map((r) => this.mapTrade(r)), nextCursor };
  }

  tradesAfterId(owner: string, pda: string, afterId: number): TradePublic[] {
    const rows = safeRead([] as CompletedTradeRow[], () =>
      this.raw
        .prepare(
          `SELECT ct.*, s.name AS strategy_name FROM completed_trades ct
           LEFT JOIN strategies s ON s.id = ct.sid
           WHERE ct.vault IN (?, ?) AND ct.id > ? ORDER BY ct.id ASC`,
        )
        .all(owner, pda, afterId) as CompletedTradeRow[],
    );
    return rows.map((r) => this.mapTrade(r));
  }

  maxTradeId(): number {
    return safeRead(0, () => {
      const row = this.raw
        .prepare('SELECT COALESCE(MAX(id), 0) AS m FROM completed_trades')
        .get() as { m: number };
      return row.m;
    });
  }

  realizedPnlLamports(owner: string, pda: string): number {
    return safeRead(0, () => {
      const row = this.raw
        .prepare(
          'SELECT COALESCE(SUM(pnl_sol), 0) AS pnl FROM completed_trades WHERE vault IN (?, ?)',
        )
        .get(owner, pda) as { pnl: number };
      return row.pnl;
    });
  }

  // ── subscriptions (read-only mirror; aggregate lamports only — A9) ─────────

  subscriptionsFor(owner: string, pda: string): SubscriptionRow[] {
    return safeRead([] as SubscriptionRow[], () =>
      this.raw
        .prepare('SELECT * FROM subscriptions WHERE vault IN (?, ?)')
        .all(owner, pda) as SubscriptionRow[],
    );
  }

  // ── vaults (API upserts on first-connect; engine owns the money columns) ───

  /** Read an engine-published kv value (engine is the sole writer). */
  kvGet(key: string): string | null {
    const row = this.raw
      .prepare('SELECT value FROM engine_kv WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  getVaultRow(owner: string): VaultRow | undefined {
    return this.raw.prepare('SELECT * FROM vaults WHERE owner = ?').get(owner) as
      | VaultRow
      | undefined;
  }

  /** INSERT OR IGNORE — never clobbers engine-maintained columns. */
  upsertVaultRow(owner: string, pda: string, referrer: string | null): void {
    this.raw
      .prepare(
        `INSERT OR IGNORE INTO vaults(owner, pda, referrer, converted_usd, cum_net_usd, created_at)
         VALUES (?, ?, ?, 0, 0, ?)`,
      )
      .run(owner, pda, referrer, Math.floor(Date.now() / 1000));
  }

  // ── referrals (API-owned; PRD §6.4 first-bind-wins) ────────────────────────

  getReferralRow(wallet: string): ReferralRow | undefined {
    return this.raw.prepare('SELECT * FROM referrals WHERE wallet = ?').get(wallet) as
      | ReferralRow
      | undefined;
  }

  codeInUse(code: string): boolean {
    return (
      this.raw.prepare('SELECT 1 FROM referrals WHERE code = ?').get(code) !== undefined
    );
  }

  /** First-ever row wins; an existing row is never modified (never re-bind). */
  insertReferralRowIfAbsent(wallet: string, referrer: string | null, code: string): void {
    this.raw
      .prepare(
        'INSERT OR IGNORE INTO referrals(wallet, referrer, code, bound_at) VALUES (?, ?, ?, ?)',
      )
      .run(wallet, referrer, code, Math.floor(Date.now() / 1000));
  }

  countInvited(referrer: string): number {
    const row = this.raw
      .prepare('SELECT COUNT(*) AS n FROM referrals WHERE referrer = ?')
      .get(referrer) as { n: number };
    return row.n;
  }

  /** Invitees with ≥1 active subscription (aggregate count only). */
  countActiveInvited(referrer: string): number {
    return safeRead(0, () => {
      const row = this.raw
        .prepare(
          `SELECT COUNT(DISTINCT r.wallet) AS n FROM referrals r
           JOIN vaults v ON v.owner = r.wallet
           JOIN subscriptions sub ON sub.vault IN (v.owner, v.pda) AND sub.active = 1
           WHERE r.referrer = ?`,
        )
        .get(referrer) as { n: number };
      return row.n;
    });
  }

  // ── claims (API-owned log) ─────────────────────────────────────────────────

  claimsAfterId(referrer: string, afterId: number): ClaimRow[] {
    return this.raw
      .prepare('SELECT * FROM claims WHERE referrer = ? AND id > ? ORDER BY id ASC')
      .all(referrer, afterId) as ClaimRow[];
  }

  maxClaimId(): number {
    const row = this.raw
      .prepare('SELECT COALESCE(MAX(id), 0) AS m FROM claims')
      .get() as { m: number };
    return row.m;
  }

  close(): void {
    this.raw.close();
  }
}

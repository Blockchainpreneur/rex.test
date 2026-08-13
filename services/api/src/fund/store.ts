// PRD-MAINNET §7.8 + M6.1 — durable state for the mainnet fund, one sqlite
// file (fund.db) OWNED by this process. rex.db stays engine-owned (devnet);
// nothing here touches it.
//
// Contract with the pure core (shares.ts / deposits.ts):
// - The core objects stay the single in-memory truth during a process
//   lifetime; every mutation the live pipeline makes is written through to
//   sqlite in the same synchronous better-sqlite3 transaction tick.
// - On start, `loadLedger()` / `loadTracker()` hydrate the core objects.
// - REX amounts are bigint base units end-to-end and persist as DECIMAL
//   STRINGS (a float in a 6-decimal ledger produces unauditable drift).
// - users.referrer_user_id is immutable AT THE DATABASE LEVEL (trigger), not
//   just by convention (§7.2).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { FundLedger, type Lot, type UnitLot } from './shares.js';
import {
  DepositTracker,
  type DepositRow,
  type DepositState,
  type RexLegState,
  type TradeLegState,
  type TransitionRecord,
} from './deposits.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  user_id         TEXT PRIMARY KEY,
  deposit_index   INTEGER UNIQUE NOT NULL,
  deposit_address TEXT UNIQUE,
  referral_code   TEXT UNIQUE,
  referrer_user_id TEXT,
  funded_at_ms    INTEGER,
  created_at_ms   INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS users_referrer_immutable
BEFORE UPDATE OF referrer_user_id ON users
WHEN old.referrer_user_id IS NOT NULL
 AND (new.referrer_user_id IS NULL OR new.referrer_user_id != old.referrer_user_id)
BEGIN
  SELECT RAISE(ABORT, 'referrer_user_id is immutable');
END;

CREATE TABLE IF NOT EXISTS lots(
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  shares  REAL NOT NULL,
  hwm_nav REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lots_user ON lots(user_id);

CREATE TABLE IF NOT EXISTS unit_lots(
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   TEXT NOT NULL,
  units     TEXT NOT NULL,
  hwm_price REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_unit_lots_user ON unit_lots(user_id);

CREATE TABLE IF NOT EXISTS fund_kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS deposits(
  tx_signature  TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  mint          TEXT NOT NULL,
  amount_raw    TEXT NOT NULL,
  slot          INTEGER NOT NULL,
  block_time_ms INTEGER NOT NULL,
  trade_leg     TEXT NOT NULL,
  rex_leg       TEXT NOT NULL,
  retries       INTEGER NOT NULL DEFAULT 0,
  rex_retries   INTEGER NOT NULL DEFAULT 0,
  sender        TEXT
);

CREATE TABLE IF NOT EXISTS deposit_transitions(
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_signature TEXT NOT NULL,
  leg          TEXT NOT NULL,
  state        TEXT NOT NULL,
  at_ms        INTEGER NOT NULL,
  tx_hash      TEXT
);
CREATE INDEX IF NOT EXISTS idx_transitions_sig ON deposit_transitions(tx_signature, id);

CREATE TABLE IF NOT EXISTS deposit_buffer(
  user_id TEXT PRIMARY KEY,
  usdc    REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS referral_earnings(
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_user_id TEXT NOT NULL,
  invitee_user_id  TEXT NOT NULL,
  epoch_id         TEXT NOT NULL,
  stream           TEXT NOT NULL CHECK(stream IN ('A','B')),
  profit_usd       REAL NOT NULL,
  units_rex        TEXT NOT NULL,
  created_at_ms    INTEGER NOT NULL,
  paid_at_ms       INTEGER,
  UNIQUE(invitee_user_id, epoch_id, stream)
);

CREATE TABLE IF NOT EXISTS epochs(
  epoch_id        TEXT PRIMARY KEY,
  nav             REAL NOT NULL,
  rex_price_usd   REAL NOT NULL,
  completed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS withdrawals(
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  state         TEXT NOT NULL,
  amount_usd    REAL,
  created_at_ms INTEGER NOT NULL,
  seq           INTEGER NOT NULL
);
`;

export interface FundUserRow {
  user_id: string;
  deposit_index: number;
  deposit_address: string | null;
  referral_code: string | null;
  referrer_user_id: string | null;
  funded_at_ms: number | null;
  created_at_ms: number;
}

export class FundStore {
  readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- users ---------------------------------------------------------------

  /** Create-or-get a user; deposit_index is allocated monotonically (HD
   *  derivation index, §1.1 — index = user_id ordinal, never reused). */
  ensureUser(userId: string, nowMs: number): FundUserRow {
    const existing = this.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as FundUserRow | undefined;
    if (existing) return existing;
    const next = (
      this.db.prepare('SELECT COALESCE(MAX(deposit_index), -1) + 1 AS n FROM users').get() as {
        n: number;
      }
    ).n;
    this.db
      .prepare('INSERT INTO users(user_id, deposit_index, created_at_ms) VALUES (?, ?, ?)')
      .run(userId, next, nowMs);
    return this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as FundUserRow;
  }

  getUser(userId: string): FundUserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as
      | FundUserRow
      | undefined;
  }

  setDepositAddress(userId: string, address: string): void {
    this.db.prepare('UPDATE users SET deposit_address = ? WHERE user_id = ?').run(address, userId);
  }

  setReferralCode(userId: string, code: string): void {
    this.db.prepare('UPDATE users SET referral_code = ? WHERE user_id = ?').run(code, userId);
  }

  /** §7.2 binding — write-once; the trigger makes any later change throw. */
  bindReferrer(userId: string, referrerUserId: string): void {
    this.db
      .prepare('UPDATE users SET referrer_user_id = ? WHERE user_id = ?')
      .run(referrerUserId, userId);
  }

  markFunded(userId: string, atMs: number): void {
    this.db
      .prepare('UPDATE users SET funded_at_ms = COALESCE(funded_at_ms, ?) WHERE user_id = ?')
      .run(atMs, userId);
  }

  // ---- ledger snapshot (stream A/B lots + fund-level scalars) -------------

  /** Persist the FULL ledger state atomically. The fund's user count is small
   *  by design (§5 caps); a whole-snapshot rewrite inside one transaction is
   *  crash-safe and audit-trivial, which beats clever diffing here. */
  saveLedger(ledger: FundLedger): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM lots').run();
      this.db.prepare('DELETE FROM unit_lots').run();
      const insLot = this.db.prepare(
        'INSERT INTO lots(user_id, shares, hwm_nav) VALUES (?, ?, ?)',
      );
      const insUnit = this.db.prepare(
        'INSERT INTO unit_lots(user_id, units, hwm_price) VALUES (?, ?, ?)',
      );
      for (const userId of ledger.userIds()) {
        const u = ledger.user(userId);
        for (const l of u.lots) insLot.run(userId, l.shares, l.hwmNav);
        for (const l of u.unitLots) insUnit.run(userId, l.units.toString(), l.hwmPrice);
      }
      const setKv = this.db.prepare(
        'INSERT INTO fund_kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      );
      setKv.run('total_shares', String(ledger.totalShares));
      setKv.run('treasury_units', ledger.treasuryUnits.toString());
    });
    tx();
  }

  loadLedger(): FundLedger {
    const ledger = new FundLedger();
    const lotRows = this.db
      .prepare('SELECT user_id, shares, hwm_nav FROM lots ORDER BY id')
      .all() as Array<{ user_id: string; shares: number; hwm_nav: number }>;
    const byUser = new Map<string, Lot[]>();
    for (const r of lotRows) {
      const arr = byUser.get(r.user_id) ?? [];
      arr.push({ shares: r.shares, hwmNav: r.hwm_nav });
      byUser.set(r.user_id, arr);
    }
    for (const [userId, lots] of byUser) ledger.setLots(userId, lots);

    const unitRows = this.db
      .prepare('SELECT user_id, units, hwm_price FROM unit_lots ORDER BY id')
      .all() as Array<{ user_id: string; units: string; hwm_price: number }>;
    const unitsByUser = new Map<string, UnitLot[]>();
    for (const r of unitRows) {
      const arr = unitsByUser.get(r.user_id) ?? [];
      arr.push({ units: BigInt(r.units), hwmPrice: r.hwm_price });
      unitsByUser.set(r.user_id, arr);
    }
    for (const [userId, unitLots] of unitsByUser) ledger.applyUnitCharge(userId, unitLots, 0n);

    ledger.totalShares = Number(this.kv('total_shares') ?? '0');
    ledger.treasuryUnits = BigInt(this.kv('treasury_units') ?? '0');
    return ledger;
  }

  kv(key: string): string | undefined {
    const row = this.db.prepare('SELECT v FROM fund_kv WHERE k = ?').get(key) as
      | { v: string }
      | undefined;
    return row?.v;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO fund_kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, value);
  }

  getKv(key: string): string | null {
    const row = this.db.prepare('SELECT v FROM fund_kv WHERE k = ?').get(key) as { v: string } | undefined;
    return row?.v ?? null;
  }

  /** §7.2 — a referral code an invitee arrived with, parked until their first
   *  funding confirms (that's when binding is attempted). */
  setPendingReferral(userId: string, code: string): void {
    // FIRST-WRITE-WINS. `/fund/address?ref=` is unauthenticated, so a
    // last-write-wins overwrite let anyone re-park a pending code for any
    // not-yet-funded wallet (creating the row if needed) — stealing/overwriting
    // the invitee's chosen referrer right up until they fund. Once a pending
    // code is parked it is immutable until it binds or clears at funding.
    if (this.getKv(`pending_ref:${userId}`)) return;
    this.setKv(`pending_ref:${userId}`, code);
  }
  getPendingReferral(userId: string): string | null {
    return this.getKv(`pending_ref:${userId}`);
  }
  clearPendingReferral(userId: string): void {
    this.db.prepare('DELETE FROM fund_kv WHERE k = ?').run(`pending_ref:${userId}`);
  }

  // ---- deposits (two-leg FSM, §1.1/§2.2) ----------------------------------

  /** Write-through for DepositTracker.register — same idempotency key.
   *  `sender` = the deposit tx's fee payer (§7.7 funding-source signal). */
  insertDeposit(row: DepositRow, sender?: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO deposits(tx_signature, user_id, mint, amount_raw, slot, block_time_ms,
                                trade_leg, rex_leg, retries, rex_retries, sender)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.txSignature,
          row.userId,
          row.mint,
          row.amountRaw.toString(),
          row.slot,
          row.blockTimeMs,
          row.tradeLeg,
          row.rexLeg,
          row.retries,
          row.rexRetries,
          sender ?? null,
        );
      for (const t of row.history) this.appendTransitionStmt(row.txSignature, t);
    });
    tx();
  }

  /** Distinct Solana source addresses that funded this user (§7.7). */
  fundingSources(userId: string): string[] {
    return (
      this.db
        .prepare('SELECT DISTINCT sender FROM deposits WHERE user_id = ? AND sender IS NOT NULL')
        .all(userId) as Array<{ sender: string }>
    ).map((r) => r.sender);
  }

  userByReferralCode(code: string): FundUserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE referral_code = ?').get(code) as
      | FundUserRow
      | undefined;
  }

  private appendTransitionStmt(sig: string, t: TransitionRecord): void {
    this.db
      .prepare(
        'INSERT INTO deposit_transitions(tx_signature, leg, state, at_ms, tx_hash) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sig, t.leg, t.state, t.atMs, t.txHash);
  }

  /** Write-through for advance/advanceRex/recordFailure: persist the row's
   *  current legs+retries and append the new transition (if any). */
  updateDeposit(row: DepositRow, newTransition?: TransitionRecord): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE deposits SET trade_leg = ?, rex_leg = ?, retries = ?, rex_retries = ? WHERE tx_signature = ?',
        )
        .run(row.tradeLeg, row.rexLeg, row.retries, row.rexRetries, row.txSignature);
      if (newTransition) this.appendTransitionStmt(row.txSignature, newTransition);
    });
    tx();
  }

  /**
   * Boot crash-recovery (REX CRIT-2 + trade-leg C2). A hard crash can leave a
   * deposit at an in-flight leg state with an irreversible external effect
   * already done (SOL captured/converted, or USDC swapped/burned/minted/sent)
   * but the leg never settled — and nothing re-drives it (the sig is deduped,
   * the watcher cursor advanced). The per-effect amount needed to safely
   * auto-resume isn't persisted, so a blind re-drive could double-spend. Park
   * each stuck deposit in ALERT + a `${leg}_recover:` pointer (the burn/mint tx
   * hashes live in deposit_transitions) for manual reconciliation instead of a
   * silent strand. MUST run BEFORE loadTracker so the in-memory tracker reads
   * the corrected ALERT state (no DB/memory divergence). Returns affected sigs.
   */
  recoverStuckDeposits(): { rex: string[]; trade: string[] } {
    const rex: string[] = [];
    const trade: string[] = [];
    const run = this.db.transaction(() => {
      const rexStuck = this.db
        .prepare("SELECT tx_signature FROM deposits WHERE rex_leg = 'SWAPPING_REX'")
        .all() as Array<{ tx_signature: string }>;
      for (const d of rexStuck) {
        this.db.prepare("UPDATE deposits SET rex_leg = 'ALERT' WHERE tx_signature = ?").run(d.tx_signature);
        this.setKv(`rex_recover:${d.tx_signature}`, 'crash mid-SWAPPING_REX; reconcile captured SOL / bought REX');
        rex.push(d.tx_signature);
      }
      // HIGH-1 — a crash between "capture tx broadcast" and "SWAPPING_REX
      // persisted" leaves the row at PENDING_SOL_CONFIRM with the SOL possibly
      // already swept off the HD and no REX bought (the silent "aparece en cero"
      // class). onDeposit writes a `capturing:{sig}='1'` marker before the sweep
      // send and flips it to 'done' once the leg advances; a dangling '1' means
      // we died in that window. Park in ALERT for reconcile rather than lose it.
      const capStuck = this.db
        .prepare(
          "SELECT d.tx_signature FROM deposits d JOIN fund_kv f ON f.k = 'capturing:' || d.tx_signature " +
            "WHERE d.rex_leg = 'PENDING_SOL_CONFIRM' AND f.v = '1'",
        )
        .all() as Array<{ tx_signature: string }>;
      for (const d of capStuck) {
        this.db.prepare("UPDATE deposits SET rex_leg = 'ALERT' WHERE tx_signature = ?").run(d.tx_signature);
        this.setKv(
          `rex_recover:${d.tx_signature}`,
          'crash during capture; the HD may already be drained — reconcile swept SOL before any re-drive',
        );
        rex.push(d.tx_signature);
      }
      const tradeStuck = this.db
        .prepare(
          "SELECT tx_signature, trade_leg FROM deposits WHERE trade_leg IN " +
            "('SWAPPING_USDC','BRIDGING_CCTP','ARB_RECEIVED','HL_DEPOSIT_SENT','HL_CREDITED')",
        )
        .all() as Array<{ tx_signature: string; trade_leg: string }>;
      for (const d of tradeStuck) {
        this.db.prepare("UPDATE deposits SET trade_leg = 'ALERT' WHERE tx_signature = ?").run(d.tx_signature);
        this.setKv(
          `trade_recover:${d.tx_signature}`,
          `crash mid-${d.trade_leg}; reconcile bridged USDC via the burn/mint tx hashes in deposit_transitions`,
        );
        trade.push(d.tx_signature);
      }
      // A pre-swap redrive resets an ALERT leg to PENDING_SOL_CONFIRM and then
      // re-runs it; a crash in between leaves the row PENDING with a stale ALERT
      // transition in history — invisible to EVERY scan (pre-swap/parked need
      // ALERT; unstarted excludes rows with a non-PENDING transition). Re-park
      // it to ALERT so the pre-swap/parked scans re-own it. Healthy never-started
      // legs have ZERO trade transitions, so they never match here.
      const resetStuck = this.db
        .prepare(
          "SELECT d.tx_signature FROM deposits d WHERE d.trade_leg = 'PENDING_SOL_CONFIRM' " +
            "AND EXISTS (SELECT 1 FROM deposit_transitions t WHERE t.tx_signature = d.tx_signature " +
            "AND t.leg='trade' AND t.state != 'PENDING_SOL_CONFIRM')",
        )
        .all() as Array<{ tx_signature: string }>;
      for (const d of resetStuck) {
        this.db.prepare("UPDATE deposits SET trade_leg = 'ALERT' WHERE tx_signature = ?").run(d.tx_signature);
        this.setKv(
          `trade_recover:${d.tx_signature}`,
          'crash mid pre-swap re-run; re-parked to ALERT for the redrive scans',
        );
        trade.push(d.tx_signature);
      }
    });
    run();
    return { rex, trade };
  }

  saveBuffer(userId: string, usdc: number): void {
    this.db
      .prepare(
        'INSERT INTO deposit_buffer(user_id, usdc) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET usdc = excluded.usdc',
      )
      .run(userId, usdc);
  }

  loadTracker(): DepositTracker {
    const rows = this.db.prepare('SELECT * FROM deposits').all() as Array<{
      tx_signature: string;
      user_id: string;
      mint: string;
      amount_raw: string;
      slot: number;
      block_time_ms: number;
      trade_leg: TradeLegState;
      rex_leg: RexLegState;
      retries: number;
      rex_retries: number;
    }>;
    const hist = this.db
      .prepare('SELECT tx_signature, leg, state, at_ms, tx_hash FROM deposit_transitions ORDER BY id')
      .all() as Array<{
      tx_signature: string;
      leg: 'trade' | 'rex';
      state: DepositState;
      at_ms: number;
      tx_hash: string | null;
    }>;
    const histBySig = new Map<string, TransitionRecord[]>();
    for (const h of hist) {
      const arr = histBySig.get(h.tx_signature) ?? [];
      arr.push({ leg: h.leg, state: h.state, atMs: h.at_ms, txHash: h.tx_hash });
      histBySig.set(h.tx_signature, arr);
    }
    const full: DepositRow[] = rows.map((r) => ({
      userId: r.user_id,
      mint: r.mint,
      amountRaw: BigInt(r.amount_raw),
      txSignature: r.tx_signature,
      slot: r.slot,
      blockTimeMs: r.block_time_ms,
      tradeLeg: r.trade_leg,
      rexLeg: r.rex_leg,
      history: histBySig.get(r.tx_signature) ?? [],
      retries: r.retries,
      rexRetries: r.rex_retries,
    }));
    const buffers = this.db.prepare('SELECT user_id, usdc FROM deposit_buffer').all() as Array<{
      user_id: string;
      usdc: number;
    }>;
    const tracker = new DepositTracker();
    tracker.restore(
      full,
      buffers.map((b) => [b.user_id, b.usdc] as [string, number]),
    );
    return tracker;
  }

  // ---- referral earnings + epochs (§7.5/§7.6) -----------------------------

  /** §7.7.4 hold: UNPAID stream-A earnings (units_rex='0') whose invitee has
   *  HELD funding since at most `fundedBeforeMs` (i.e. funded ≥ hold ago). A
   *  held earning stays until its invitee clears the hold, then pays in a later
   *  epoch. Ordered so per-referrer aggregation is deterministic. */
  eligibleStreamAEarnings(
    fundedBeforeMs: number,
  ): Array<{ id: number; referrerUserId: string; inviteeUserId: string; profitUsd: number }> {
    return this.db
      .prepare(
        `SELECT e.id AS id, e.referrer_user_id AS r, e.invitee_user_id AS i, e.profit_usd AS p
           FROM referral_earnings e
           JOIN users u ON u.user_id = e.invitee_user_id
          WHERE e.stream = 'A' AND e.paid_at_ms IS NULL
            AND u.funded_at_ms IS NOT NULL AND u.funded_at_ms <= ?
          ORDER BY e.referrer_user_id, e.id`,
      )
      .all(fundedBeforeMs)
      .map((row) => {
        const x = row as { id: number; r: string; i: string; p: number };
        return { id: x.id, referrerUserId: x.r, inviteeUserId: x.i, profitUsd: x.p };
      });
  }

  /** Mark a stream-A earning paid (records the units it settled for + the
   *  paid_at stamp, so dust rows that settle to 0 units don't retry forever). */
  setEarningUnits(id: number, units: bigint, nowMs: number): void {
    this.db
      .prepare('UPDATE referral_earnings SET units_rex = ?, paid_at_ms = ? WHERE id = ?')
      .run(units.toString(), nowMs, id);
  }

  /** §7.5-B — UNPAID stream-B earnings (their unitsRex were already CHARGED to
   *  the invitee and sit in treasury), hold-gated like stream A. The payout is
   *  a treasury→referrer transfer of exactly `unitsRex`. */
  eligibleStreamBEarnings(
    fundedBeforeMs: number,
  ): Array<{ id: number; referrerUserId: string; inviteeUserId: string; unitsRex: bigint }> {
    return this.db
      .prepare(
        `SELECT e.id AS id, e.referrer_user_id AS r, e.invitee_user_id AS i, e.units_rex AS u
           FROM referral_earnings e
           JOIN users u2 ON u2.user_id = e.invitee_user_id
          WHERE e.stream = 'B' AND e.paid_at_ms IS NULL
            AND u2.funded_at_ms IS NOT NULL AND u2.funded_at_ms <= ?
          ORDER BY e.referrer_user_id, e.id`,
      )
      .all(fundedBeforeMs)
      .map((row) => {
        const x = row as { id: number; r: string; i: string; u: string };
        return { id: x.id, referrerUserId: x.r, inviteeUserId: x.i, unitsRex: BigInt(x.u || '0') };
      });
  }

  /** Referrer REX units RESERVED inside treasury: charged-but-unpaid stream-B
   *  earnings. Every OTHER treasury consumer (platform sweep, stream-A payout
   *  waterfall, withdraw §4.3 waterfall) must treat these as untouchable. */
  unpaidReferralBUnits(): bigint {
    const rows = this.db
      .prepare("SELECT units_rex AS u FROM referral_earnings WHERE stream = 'B' AND paid_at_ms IS NULL")
      .all() as Array<{ u: string }>;
    return rows.reduce((s, r) => s + BigInt(r.u || '0'), 0n);
  }

  /** Atomic referral-payout commit: ledger snapshot + every paid mark + the
   *  epoch payout receipt in ONE sqlite transaction. Non-atomic marking (mark
   *  rows → crash → saveLedger never runs, or vice versa) either double-pays
   *  the treasury portion on the next epoch or confiscates the earning. */
  commitPayout(
    ledger: FundLedger,
    paidRows: Array<{ id: number; units: bigint }>,
    nowMs: number,
    kvKey: string,
    kvValue: string,
    extraKv: Array<[string, string]> = [],
  ): void {
    const tx = this.db.transaction(() => {
      this.saveLedger(ledger);
      const upd = this.db.prepare(
        'UPDATE referral_earnings SET units_rex = ?, paid_at_ms = ? WHERE id = ?',
      );
      for (const r of paidRows) upd.run(r.units.toString(), nowMs, r.id);
      const kv = this.db.prepare(
        'INSERT INTO fund_kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      );
      kv.run(kvKey, kvValue);
      // Extra kv writes ride the SAME transaction as the ledger snapshot — used
      // for the stream-A parked-residual reserve, which must stay consistent
      // with treasuryUnits (both persist together or neither).
      for (const [k, v] of extraKv) kv.run(k, v);
    });
    tx();
  }

  /** Stream-A referrer REX bought on an under-filled residual buy and parked in
   *  treasury (units_rex on unpaid A rows is '0' until payout, so this can't be
   *  SUMmed from the rows — it's tracked explicitly). RESERVED: the platform
   *  sweep and the withdraw waterfall must exclude it, else the same referrer
   *  REX is swept to the collector and re-bought next epoch. */
  parkedReferralAUnits(): bigint {
    return BigInt(this.getKv('ref_parked_a_units') ?? '0');
  }

  /** REX units of platform-sweep intents that were BROADCAST but not yet
   *  confirmed+debited (`fee_swept:%` = `pending:<units>`). They have already
   *  physically LEFT the vault, so treasury still counts them but on-chain does
   *  not — reserve them from both a fresh sweep (else double-send across a
   *  half-day boundary) and the withdraw waterfall (else spend units that are
   *  gone). Resolved by reconcilePendingSweeps / reconcileFeeDebits. */
  pendingSweepUnits(): bigint {
    const rows = this.db
      .prepare("SELECT v FROM fund_kv WHERE k LIKE 'fee_swept:%' AND v LIKE 'pending:%'")
      .all() as Array<{ v: string }>;
    return rows.reduce((s, r) => {
      const n = r.v.split(':')[1] ?? '0';
      return s + (/^\d+$/.test(n) ? BigInt(n) : 0n);
    }, 0n);
  }

  /** Persist the ledger snapshot AND any withdraw-time referral-earning rows in
   *  ONE sqlite transaction. Non-atomic (the old two-call form) had two crash
   *  losses: a stream-A row landing without the fee-mint save pays a referrer
   *  for a fee never charged (and re-runs double-pay); a stream-B row failing to
   *  land after the ledger save leaves the referrer's units in treasury unseen
   *  by `unpaidReferralBUnits`, so the hourly sweep confiscates them to the
   *  collector. Both are impossible when the two writes share a transaction. */
  saveLedgerWithEarnings(
    ledger: FundLedger,
    earnings: Array<{
      referrerUserId: string;
      inviteeUserId: string;
      epochId: string;
      stream: 'A' | 'B';
      profitUsd: number;
      unitsRex: bigint;
      nowMs: number;
    }>,
  ): void {
    const tx = this.db.transaction(() => {
      this.saveLedger(ledger);
      for (const e of earnings) this.recordReferralEarning(e);
    });
    tx();
  }

  /** Idempotent per (invitee, epoch, stream) — a re-run of the same epoch
   *  writes nothing and reports false. */
  recordReferralEarning(e: {
    referrerUserId: string;
    inviteeUserId: string;
    epochId: string;
    stream: 'A' | 'B';
    profitUsd: number;
    unitsRex: bigint;
    nowMs: number;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO referral_earnings
           (referrer_user_id, invitee_user_id, epoch_id, stream, profit_usd, units_rex, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.referrerUserId,
        e.inviteeUserId,
        e.epochId,
        e.stream,
        e.profitUsd,
        e.unitsRex.toString(),
        e.nowMs,
      );
    return res.changes > 0;
  }

  epochCompleted(epochId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM epochs WHERE epoch_id = ?').get(epochId);
  }

  /** Commit an epoch: ledger snapshot + earnings + epoch mark in ONE sqlite
   *  transaction — a crash mid-crystallization can never leave half a
   *  population with advanced HWMs on disk (§7.6). */
  commitEpoch(
    epochId: string,
    nav: number,
    rexPriceUsd: number,
    nowMs: number,
    ledger: FundLedger,
    earnings: Array<{
      referrerUserId: string;
      inviteeUserId: string;
      stream: 'A' | 'B';
      profitUsd: number;
      unitsRex: bigint;
    }>,
  ): void {
    const tx = this.db.transaction(() => {
      if (this.epochCompleted(epochId)) throw new Error(`epoch ${epochId} already committed`);
      this.saveLedger(ledger);
      // STRICT inserts here (no OR IGNORE): epoch-level idempotency is the
      // epochs mark above; inside one commit, a constraint hit (bad stream,
      // duplicate invitee/stream) is a caller bug that must abort the whole
      // transaction, never vanish silently.
      const ins = this.db.prepare(
        `INSERT INTO referral_earnings
           (referrer_user_id, invitee_user_id, epoch_id, stream, profit_usd, units_rex, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of earnings) {
        ins.run(e.referrerUserId, e.inviteeUserId, epochId, e.stream, e.profitUsd, e.unitsRex.toString(), nowMs);
      }
      this.db
        .prepare('INSERT INTO epochs(epoch_id, nav, rex_price_usd, completed_at_ms) VALUES (?, ?, ?, ?)')
        .run(epochId, nav, rexPriceUsd, nowMs);
    });
    tx();
  }

  // ---- withdrawals queue (§4.1) -------------------------------------------

  enqueueWithdrawal(id: string, userId: string, amountUsd: number | null, nowMs: number): void {
    const seq = (
      this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM withdrawals').get() as {
        n: number;
      }
    ).n;
    this.db
      .prepare(
        'INSERT INTO withdrawals(id, user_id, state, amount_usd, created_at_ms, seq) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, userId, 'QUEUED', amountUsd, nowMs, seq);
  }

  setWithdrawalState(id: string, state: string): void {
    this.db.prepare('UPDATE withdrawals SET state = ? WHERE id = ?').run(state, id);
  }

  pendingWithdrawals(): Array<{ id: string; user_id: string; state: string; seq: number }> {
    return this.db
      .prepare(
        "SELECT id, user_id, state, seq FROM withdrawals WHERE state NOT IN ('DONE','FAILED') ORDER BY seq",
      )
      .all() as Array<{ id: string; user_id: string; state: string; seq: number }>;
  }
}

//! SQLite data layer — schema verbatim from INTERFACES.md §5 (`data/rex.db`,
//! WAL; engine = sole writer of engine-owned tables, api = reader + writer of
//! its own tables: vaults-upsert / referrals / claims).
//!
//! CONTRACT (coordinator decision 2026-07-26): every `vault` column in
//! fills / completed_trades / subscriptions / positions_mirror /
//! rex_conversions stores the vault OWNER base58 address, never the PDA.
//! The API tolerates both; owner is the standard.
//!
//! `engine_kv` is an engine-PRIVATE internal table (crash-safe cursors: last
//! seen vault lamports, reconcile timestamps). Server-only, never exposed —
//! flagged in STATUS.md as an internal extension, same class as
//! positions_mirror.

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;

use crate::types::now_ts;

pub struct Db {
    conn: Mutex<Connection>,
}

/// One row of `fills` (INTERFACES §5). `vault` = OWNER base58.
#[derive(Debug, Clone)]
pub struct FillRow {
    pub leader_sig: String,
    pub vault: String,
    pub sid: u16,
    pub mint: String,
    pub side: String,
    /// Leader fill price, lamports per raw token unit.
    pub leader_fill: f64,
    /// Our fill price, lamports per raw token unit (0 when not landed).
    pub our_fill: f64,
    /// Raw token quantity moved (0 when not landed).
    pub qty: u64,
    /// Lamports moved: buys = SOL in; sells = gross SOL out.
    pub sol_amount: u64,
    pub latency_ms: i64,
    pub fidelity_bps: i64,
    pub to_collector: u64,
    pub to_referrer: u64,
    pub sig: Option<String>,
    pub slot_delta: i64,
    pub status: String,
    pub ts: i64,
}

#[derive(Debug, Clone)]
pub struct LandedFill {
    pub id: i64,
    pub side: String,
    pub qty: u64,
    pub sol_amount: u64,
    pub to_collector: u64,
    pub to_referrer: u64,
    pub latency_ms: i64,
    pub sig: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone)]
pub struct VaultMoney {
    pub converted_usd: f64,
    pub cum_net_usd: f64,
}

#[derive(Debug, Clone)]
pub struct MirrorPosition {
    pub vault: String,
    pub sid: u16,
    pub mint: String,
    pub qty: u64,
    pub wac: u128,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("creating db dir {}", dir.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("opening sqlite db {}", path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "busy_timeout", 5000i64)?;
        let db = Self { conn: Mutex::new(conn) };
        db.ensure_schema()?;
        Ok(db)
    }

    fn ensure_schema(&self) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex");
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS strategies(
              id INTEGER PRIMARY KEY, leader TEXT, name TEXT, risk_band INTEGER,
              max_aum INTEGER, current_aum INTEGER DEFAULT 0,
              active INTEGER DEFAULT 1, accepting INTEGER DEFAULT 1);
            CREATE TABLE IF NOT EXISTS vaults(
              owner TEXT PRIMARY KEY, pda TEXT, referrer TEXT,
              converted_usd REAL DEFAULT 0, cum_net_usd REAL DEFAULT 0,
              created_at INTEGER);
            CREATE TABLE IF NOT EXISTS subscriptions(
              vault TEXT, sid INTEGER, allocation INTEGER,
              deployed INTEGER DEFAULT 0, loss_carry INTEGER DEFAULT 0,
              active INTEGER, exit_requested INTEGER DEFAULT 0,
              PRIMARY KEY(vault, sid));
            CREATE TABLE IF NOT EXISTS positions_mirror(
              vault TEXT, sid INTEGER, mint TEXT, qty INTEGER, wac TEXT,
              updated_at INTEGER, PRIMARY KEY(vault, sid, mint));
            CREATE TABLE IF NOT EXISTS fills(
              id INTEGER PRIMARY KEY AUTOINCREMENT, leader_sig TEXT, vault TEXT,
              sid INTEGER, mint TEXT, side TEXT, leader_fill REAL, our_fill REAL,
              qty INTEGER, sol_amount INTEGER, latency_ms INTEGER,
              fidelity_bps INTEGER, to_collector INTEGER DEFAULT 0,
              to_referrer INTEGER DEFAULT 0, sig TEXT, slot_delta INTEGER,
              status TEXT, ts INTEGER);
            CREATE INDEX IF NOT EXISTS idx_fills_vsm ON fills(vault, sid, mint, id);
            CREATE TABLE IF NOT EXISTS completed_trades(
              id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT, sid INTEGER,
              mint TEXT, symbol TEXT, entry_ts INTEGER, exit_ts INTEGER,
              duration_s INTEGER, size_sol REAL, pnl_pct REAL, pnl_sol INTEGER,
              matched_ms INTEGER, sig_entry TEXT, sig_exit TEXT);
            CREATE TABLE IF NOT EXISTS referrals(
              wallet TEXT PRIMARY KEY, referrer TEXT, code TEXT UNIQUE,
              bound_at INTEGER);
            CREATE TABLE IF NOT EXISTS claims(
              id INTEGER PRIMARY KEY AUTOINCREMENT, referrer TEXT,
              amount INTEGER, sig TEXT, ts INTEGER);
            CREATE TABLE IF NOT EXISTS rex_conversions(
              id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT, usd REAL,
              lamports INTEGER, sig TEXT, ts INTEGER);
            CREATE TABLE IF NOT EXISTS strategy_metrics_daily(
              sid INTEGER, day TEXT, roi_7d REAL, win_rate REAL, equity REAL,
              PRIMARY KEY(sid, day));
            CREATE TABLE IF NOT EXISTS events(
              id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, payload TEXT,
              ts INTEGER);
            CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, id);
            -- sells halted by Config.paused persist here until the resume
            -- drain (A5: sells are deferred by pause, NEVER lost)
            CREATE TABLE IF NOT EXISTS pending_sells(
              vault TEXT, sid INTEGER, mint TEXT, qty INTEGER,
              created_at INTEGER, PRIMARY KEY(vault, sid, mint));
            -- engine-private (see module header)
            CREATE TABLE IF NOT EXISTS engine_kv(
              key TEXT PRIMARY KEY, value TEXT);
            "#,
        )?;
        Ok(())
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        let conn = self.conn.lock().expect("db mutex");
        f(&conn).context("sqlite operation failed")
    }

    // ---- events / dedup --------------------------------------------------

    pub fn record_event(&self, kind: &str, payload: &serde_json::Value) -> Result<()> {
        let payload = payload.to_string();
        self.with(|c| {
            c.execute(
                "INSERT INTO events(kind, payload, ts) VALUES (?1, ?2, ?3)",
                params![kind, payload, now_ts()],
            )
            .map(|_| ())
        })
    }

    /// Devnet dedup (PRD §4.1): SQLite half of the in-process HashSet + SQLite
    /// pair. Returns true if the signature was newly marked (i.e. not seen).
    pub fn mark_copied_sig(&self, leader_sig: &str) -> Result<bool> {
        self.with(|c| {
            c.execute(
                "INSERT INTO events(kind, payload, ts)
                 SELECT 'copied_sig', ?1, ?2
                 WHERE NOT EXISTS (
                   SELECT 1 FROM events WHERE kind = 'copied_sig' AND payload = ?1)",
                params![leader_sig, now_ts()],
            )
        })
        .map(|n| n > 0)
    }

    /// Recent copied sigs, to seed the in-process dedup set on restart.
    pub fn recent_copied_sigs(&self, since_ts: i64) -> Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT payload FROM events WHERE kind = 'copied_sig' AND ts >= ?1",
            )?;
            let rows = st.query_map(params![since_ts], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
    }

    // ---- engine_kv -------------------------------------------------------

    pub fn kv_get(&self, key: &str) -> Result<Option<String>> {
        self.with(|c| {
            c.query_row("SELECT value FROM engine_kv WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()
        })
    }

    pub fn kv_set(&self, key: &str, value: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO engine_kv(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
        })
    }

    // ---- pending sells (Config.paused deferral — A5) ---------------------

    /** Accumulate a halted sell; repeats on the same position sum the qty. */
    pub fn add_pending_sell(&self, vault: &str, sid: u16, mint: &str, qty: u64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO pending_sells(vault, sid, mint, qty, created_at)
                 VALUES (?1, ?2, ?3, ?4, strftime('%s','now'))
                 ON CONFLICT(vault, sid, mint) DO UPDATE SET qty = qty + excluded.qty",
                params![vault, sid as i64, mint, qty as i64],
            )
            .map(|_| ())
        })
    }

    pub fn take_pending_sells(&self) -> Result<Vec<(String, u16, String, u64)>> {
        self.with(|c| {
            let mut st =
                c.prepare("SELECT vault, sid, mint, qty FROM pending_sells ORDER BY created_at")?;
            let rows: Vec<(String, u16, String, u64)> = st
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)? as u16,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })?
                .collect::<std::result::Result<_, _>>()?;
            Ok(rows)
        })
    }

    pub fn delete_pending_sell(&self, vault: &str, sid: u16, mint: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "DELETE FROM pending_sells WHERE vault = ?1 AND sid = ?2 AND mint = ?3",
                params![vault, sid as i64, mint],
            )
            .map(|_| ())
        })
    }

    /** Has this vault EVER had a deposit/withdraw credited to the ledger?
     *  Gates first-sighting credits: a previously-credited vault whose
     *  cum_net_usd legitimately returned to 0 (net-zero deposits, retained
     *  PnL) must not be re-credited after a kv wipe. Deliberately NOT based
     *  on fills — a fast first copy-buy landing before the first reconcile
     *  pass must not disqualify a genuinely new depositor. (A FULL db wipe
     *  loses this signal too; that recovery is a manual on-chain replay.) */
    pub fn has_deposit_event(&self, vault: &str) -> Result<bool> {
        self.with(|c| {
            let n: i64 = c.query_row(
                "SELECT COUNT(*) FROM events
                 WHERE kind IN ('DEPOSIT_DETECTED','WITHDRAW_DETECTED')
                   AND payload LIKE '%' || ?1 || '%' LIMIT 1",
                params![vault],
                |r| r.get(0),
            )?;
            Ok(n > 0)
        })
    }

    // ---- strategies mirror ----------------------------------------------

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_strategy(
        &self,
        id: u16,
        leader: &str,
        name: &str,
        risk_band: u8,
        max_aum: u64,
        current_aum: u64,
        active: bool,
        accepting: bool,
    ) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO strategies(id, leader, name, risk_band, max_aum, current_aum, active, accepting)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET leader = excluded.leader,
                   name = excluded.name, risk_band = excluded.risk_band,
                   max_aum = excluded.max_aum, current_aum = excluded.current_aum,
                   active = excluded.active, accepting = excluded.accepting",
                params![
                    id,
                    leader,
                    name,
                    risk_band,
                    max_aum as i64,
                    current_aum as i64,
                    active as i64,
                    accepting as i64
                ],
            )
            .map(|_| ())
        })
    }

    // ---- vaults (engine owns money columns; INSERT never clobbers) -------

    pub fn upsert_vault(&self, owner: &str, pda: &str, referrer: Option<&str>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO vaults(owner, pda, referrer, converted_usd, cum_net_usd, created_at)
                 VALUES (?1, ?2, ?3, 0, 0, ?4)
                 ON CONFLICT(owner) DO UPDATE SET pda = excluded.pda,
                   referrer = COALESCE(vaults.referrer, excluded.referrer)",
                params![owner, pda, referrer, now_ts()],
            )
            .map(|_| ())
        })
    }

    pub fn vault_money(&self, owner: &str) -> Result<Option<VaultMoney>> {
        self.with(|c| {
            c.query_row(
                "SELECT converted_usd, cum_net_usd FROM vaults WHERE owner = ?1",
                params![owner],
                |r| {
                    Ok(VaultMoney { converted_usd: r.get(0)?, cum_net_usd: r.get(1)? })
                },
            )
            .optional()
        })
    }

    pub fn all_vault_owners(&self) -> Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT owner FROM vaults")?;
            let rows = st.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
    }

    pub fn add_cum_net_usd(&self, owner: &str, delta_usd: f64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE vaults SET cum_net_usd = MAX(0, cum_net_usd + ?2) WHERE owner = ?1",
                params![owner, delta_usd],
            )
            .map(|_| ())
        })
    }

    pub fn add_converted_usd(&self, owner: &str, delta_usd: f64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE vaults SET converted_usd = MAX(0, converted_usd + ?2) WHERE owner = ?1",
                params![owner, delta_usd],
            )
            .map(|_| ())
        })
    }

    // ---- subscriptions mirror (vault = OWNER) ----------------------------

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_subscription(
        &self,
        owner: &str,
        sid: u16,
        allocation: u64,
        deployed: u64,
        loss_carry: u64,
        active: bool,
        exit_requested: bool,
    ) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO subscriptions(vault, sid, allocation, deployed, loss_carry, active, exit_requested)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(vault, sid) DO UPDATE SET
                   allocation = excluded.allocation, deployed = excluded.deployed,
                   loss_carry = excluded.loss_carry, active = excluded.active,
                   exit_requested = excluded.exit_requested",
                params![
                    owner,
                    sid,
                    allocation as i64,
                    deployed as i64,
                    loss_carry as i64,
                    active as i64,
                    exit_requested as i64
                ],
            )
            .map(|_| ())
        })
    }

    /// (allocation, deployed) for one subscription mirror row.
    pub fn positions_owner_sub_row(&self, owner: &str, sid: u16) -> Result<Option<(u64, u64)>> {
        self.with(|c| {
            c.query_row(
                "SELECT allocation, deployed FROM subscriptions WHERE vault = ?1 AND sid = ?2",
                params![owner, sid],
                |r| {
                    Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64))
                },
            )
            .optional()
        })
    }

    pub fn sub_loss_carry(&self, owner: &str, sid: u16) -> Result<Option<u64>> {
        self.with(|c| {
            c.query_row(
                "SELECT loss_carry FROM subscriptions WHERE vault = ?1 AND sid = ?2",
                params![owner, sid],
                |r| Ok(r.get::<_, i64>(0)? as u64),
            )
            .optional()
        })
    }

    pub fn set_sub_loss_carry(&self, owner: &str, sid: u16, loss_carry: u64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE subscriptions SET loss_carry = ?3 WHERE vault = ?1 AND sid = ?2",
                params![owner, sid, loss_carry as i64],
            )
            .map(|_| ())
        })
    }

    /// Inline mirror maintenance between reconciler sweeps (chain remains the
    /// authority; the 60 s reconcile overwrites any drift).
    pub fn adjust_sub_deployed(&self, owner: &str, sid: u16, delta: i64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE subscriptions
                 SET deployed = MAX(0, deployed + ?3)
                 WHERE vault = ?1 AND sid = ?2",
                params![owner, sid, delta],
            )
            .map(|_| ())
        })
    }

    /// Referrer base58 for a vault owner (None = non-referred).
    pub fn vault_referrer(&self, owner: &str) -> Result<Option<String>> {
        Ok(self
            .with(|c| {
                c.query_row(
                    "SELECT referrer FROM vaults WHERE owner = ?1",
                    params![owner],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()
            })?
            .flatten())
    }

    /// Owners with an active, non-exit-requested subscription to `sid` (buy fan-out).
    pub fn active_subscribers(&self, sid: u16) -> Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT vault FROM subscriptions
                 WHERE sid = ?1 AND active = 1 AND exit_requested = 0",
            )?;
            let rows = st.query_map(params![sid], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
    }

    // ---- positions mirror (vault = OWNER; server-only, never exposed) ----

    pub fn get_position(&self, owner: &str, sid: u16, mint: &str) -> Result<Option<(u64, u128)>> {
        self.with(|c| {
            c.query_row(
                "SELECT qty, wac FROM positions_mirror WHERE vault = ?1 AND sid = ?2 AND mint = ?3",
                params![owner, sid, mint],
                |r| {
                    let qty: i64 = r.get(0)?;
                    let wac: String = r.get(1)?;
                    Ok((qty as u64, wac.parse::<u128>().unwrap_or(0)))
                },
            )
            .optional()
        })
    }

    pub fn upsert_position(&self, owner: &str, sid: u16, mint: &str, qty: u64, wac: u128) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO positions_mirror(vault, sid, mint, qty, wac, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(vault, sid, mint) DO UPDATE SET qty = excluded.qty,
                   wac = excluded.wac, updated_at = excluded.updated_at",
                params![owner, sid, mint, qty as i64, wac.to_string(), now_ts()],
            )
            .map(|_| ())
        })
    }

    pub fn delete_position(&self, owner: &str, sid: u16, mint: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "DELETE FROM positions_mirror WHERE vault = ?1 AND sid = ?2 AND mint = ?3",
                params![owner, sid, mint],
            )
            .map(|_| ())
        })
    }

    /// All open mirror positions for one sid (sell fan-out: sells mirror for
    /// every holder, active or not — CLAUDE.md hard rule).
    pub fn positions_for_sid(&self, sid: u16) -> Result<Vec<MirrorPosition>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT vault, sid, mint, qty, wac FROM positions_mirror
                 WHERE sid = ?1 AND qty > 0",
            )?;
            let rows = st.query_map(params![sid], |r| {
                let qty: i64 = r.get(3)?;
                let wac: String = r.get(4)?;
                Ok(MirrorPosition {
                    vault: r.get(0)?,
                    sid: r.get::<_, i64>(1)? as u16,
                    mint: r.get(2)?,
                    qty: qty as u64,
                    wac: wac.parse::<u128>().unwrap_or(0),
                })
            })?;
            rows.collect()
        })
    }

    pub fn positions_for_owner(&self, owner: &str) -> Result<Vec<MirrorPosition>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT vault, sid, mint, qty, wac FROM positions_mirror
                 WHERE vault = ?1 AND qty > 0",
            )?;
            let rows = st.query_map(params![owner], |r| {
                let qty: i64 = r.get(3)?;
                let wac: String = r.get(4)?;
                Ok(MirrorPosition {
                    vault: r.get(0)?,
                    sid: r.get::<_, i64>(1)? as u16,
                    mint: r.get(2)?,
                    qty: qty as u64,
                    wac: wac.parse::<u128>().unwrap_or(0),
                })
            })?;
            rows.collect()
        })
    }

    // ---- fills -----------------------------------------------------------

    pub fn insert_fill(&self, f: &FillRow) -> Result<i64> {
        self.with(|c| {
            c.execute(
                "INSERT INTO fills(leader_sig, vault, sid, mint, side, leader_fill,
                   our_fill, qty, sol_amount, latency_ms, fidelity_bps,
                   to_collector, to_referrer, sig, slot_delta, status, ts)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
                params![
                    f.leader_sig,
                    f.vault,
                    f.sid,
                    f.mint,
                    f.side,
                    f.leader_fill,
                    f.our_fill,
                    f.qty as i64,
                    f.sol_amount as i64,
                    f.latency_ms,
                    f.fidelity_bps,
                    f.to_collector as i64,
                    f.to_referrer as i64,
                    f.sig,
                    f.slot_delta,
                    f.status,
                    f.ts
                ],
            )?;
            Ok(c.last_insert_rowid())
        })
    }

    pub fn set_fill_status(&self, id: i64, status: &str) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE fills SET status = ?2 WHERE id = ?1", params![id, status])
                .map(|_| ())
        })
    }

    /// LANDED fills for (owner, sid, mint) strictly after the given fill id —
    /// the open cycle. Entry/exit/pnl for completed_trades are derived from
    /// this window; no extra table needed.
    pub fn landed_fills_after(
        &self,
        owner: &str,
        sid: u16,
        mint: &str,
        after_id: i64,
    ) -> Result<Vec<LandedFill>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, side, qty, sol_amount, to_collector, to_referrer,
                        latency_ms, sig, ts
                 FROM fills
                 WHERE vault = ?1 AND sid = ?2 AND mint = ?3 AND id > ?4
                   AND status = 'LANDED'
                 ORDER BY id ASC",
            )?;
            let rows = st.query_map(params![owner, sid, mint, after_id], |r| {
                Ok(LandedFill {
                    id: r.get(0)?,
                    side: r.get(1)?,
                    qty: r.get::<_, i64>(2)? as u64,
                    sol_amount: r.get::<_, i64>(3)? as u64,
                    to_collector: r.get::<_, i64>(4)? as u64,
                    to_referrer: r.get::<_, i64>(5)? as u64,
                    latency_ms: r.get(6)?,
                    sig: r.get(7)?,
                    ts: r.get(8)?,
                })
            })?;
            rows.collect()
        })
    }

    /// Sum of landed lamport flow deltas for a vault since `since_ts`, from
    /// the engine's own ledger: sells credit (gross − fees), buys debit.
    /// Used by the reconciler to isolate deposits/withdrawals.
    pub fn landed_flow_since(&self, owner: &str, since_ts: i64) -> Result<i64> {
        self.with(|c| {
            c.query_row(
                "SELECT COALESCE(SUM(CASE WHEN side = 'SELL'
                     THEN sol_amount - to_collector - to_referrer
                     ELSE -sol_amount END), 0)
                 FROM fills
                 WHERE vault = ?1 AND status = 'LANDED' AND ts >= ?2",
                params![owner, since_ts],
                |r| r.get::<_, i64>(0),
            )
        })
    }

    pub fn rex_lamports_since(&self, owner: &str, since_ts: i64) -> Result<i64> {
        self.with(|c| {
            c.query_row(
                "SELECT COALESCE(SUM(lamports), 0) FROM rex_conversions
                 WHERE vault = ?1 AND ts >= ?2",
                params![owner, since_ts],
                |r| r.get::<_, i64>(0),
            )
        })
    }

    /// sid of the most recent fill touching (owner, mint) — orphan repair.
    pub fn last_fill_sid(&self, owner: &str, mint: &str) -> Result<Option<u16>> {
        self.with(|c| {
            c.query_row(
                "SELECT sid FROM fills WHERE vault = ?1 AND mint = ?2 ORDER BY id DESC LIMIT 1",
                params![owner, mint],
                |r| Ok(r.get::<_, i64>(0)? as u16),
            )
            .optional()
        })
    }

    /// Σ landed to_referrer across every vault referred by `referrer`
    /// (referral lifetime assert, PRD §5).
    pub fn referrer_accrual_sum(&self, referrer: &str) -> Result<u64> {
        self.with(|c| {
            c.query_row(
                "SELECT COALESCE(SUM(f.to_referrer), 0) FROM fills f
                 JOIN vaults v ON v.owner = f.vault
                 WHERE v.referrer = ?1 AND f.status = 'LANDED'",
                params![referrer],
                |r| Ok(r.get::<_, i64>(0)? as u64),
            )
        })
    }

    // ---- completed trades (engine writes at position close ONLY) ---------

    #[allow(clippy::too_many_arguments)]
    pub fn insert_completed_trade(
        &self,
        owner: &str,
        sid: u16,
        mint: &str,
        symbol: &str,
        entry_ts: i64,
        exit_ts: i64,
        size_sol: f64,
        pnl_pct: f64,
        pnl_sol: i64,
        matched_ms: i64,
        sig_entry: &str,
        sig_exit: &str,
    ) -> Result<i64> {
        self.with(|c| {
            c.execute(
                "INSERT INTO completed_trades(vault, sid, mint, symbol, entry_ts,
                   exit_ts, duration_s, size_sol, pnl_pct, pnl_sol, matched_ms,
                   sig_entry, sig_exit)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![
                    owner,
                    sid,
                    mint,
                    symbol,
                    entry_ts,
                    exit_ts,
                    (exit_ts - entry_ts).max(0),
                    size_sol,
                    pnl_pct,
                    pnl_sol,
                    matched_ms,
                    sig_entry,
                    sig_exit
                ],
            )?;
            Ok(c.last_insert_rowid())
        })
    }

    /// Fill id of the exit fill of the last completed trade for the tuple —
    /// the open cycle starts after this id (0 when never closed).
    pub fn last_cycle_boundary(&self, owner: &str, sid: u16, mint: &str) -> Result<i64> {
        self.with(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(f.id), 0) FROM fills f
                 JOIN completed_trades ct ON ct.sig_exit = f.sig
                 WHERE f.vault = ?1 AND f.sid = ?2 AND f.mint = ?3",
                params![owner, sid, mint],
                |r| r.get::<_, i64>(0),
            )
        })
    }

    // ---- rex conversions (ops-only) --------------------------------------

    pub fn insert_rex_conversion(&self, owner: &str, usd: f64, lamports: u64, sig: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO rex_conversions(vault, usd, lamports, sig, ts)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![owner, usd, lamports as i64, sig, now_ts()],
            )
            .map(|_| ())
        })
    }

    // ---- strategy metrics ------------------------------------------------

    /// Recompute today's row for `sid` from completed_trades.
    pub fn refresh_metrics_daily(&self, sid: u16) -> Result<()> {
        let now = now_ts();
        let day = {
            // UTC date string YYYY-MM-DD from unix ts (no chrono dependency).
            let days = now / 86_400;
            let mut y = 1970i64;
            let mut d = days;
            loop {
                let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
                let len = if leap { 366 } else { 365 };
                if d < len {
                    break;
                }
                d -= len;
                y += 1;
            }
            let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
            let ml = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
            let mut m = 0usize;
            while d >= ml[m] {
                d -= ml[m];
                m += 1;
            }
            format!("{y:04}-{:02}-{:02}", m + 1, d + 1)
        };
        self.with(|c| {
            let week_ago = now - 7 * 86_400;
            let (pnl7, size7): (i64, f64) = c.query_row(
                "SELECT COALESCE(SUM(pnl_sol), 0), COALESCE(SUM(size_sol), 0)
                 FROM completed_trades WHERE sid = ?1 AND exit_ts >= ?2",
                params![sid, week_ago],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let (wins, total): (i64, i64) = c.query_row(
                "SELECT COALESCE(SUM(pnl_sol > 0), 0), COUNT(*)
                 FROM completed_trades WHERE sid = ?1",
                params![sid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let equity: i64 = c.query_row(
                "SELECT COALESCE(SUM(pnl_sol), 0) FROM completed_trades WHERE sid = ?1",
                params![sid],
                |r| r.get(0),
            )?;
            let roi_7d = if size7 > 0.0 { (pnl7 as f64 / 1e9) / size7 * 100.0 } else { 0.0 };
            let win_rate = if total > 0 { wins as f64 / total as f64 } else { 0.0 };
            c.execute(
                "INSERT INTO strategy_metrics_daily(sid, day, roi_7d, win_rate, equity)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(sid, day) DO UPDATE SET roi_7d = excluded.roi_7d,
                   win_rate = excluded.win_rate, equity = excluded.equity",
                params![sid, day, roi_7d, win_rate, equity as f64 / 1e9],
            )?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Db {
        let conn = Connection::open_in_memory().unwrap();
        let db = Db { conn: Mutex::new(conn) };
        db.ensure_schema().unwrap();
        db
    }

    #[test]
    fn dedup_marks_once() {
        let db = mem_db();
        assert!(db.mark_copied_sig("sigA").unwrap());
        assert!(!db.mark_copied_sig("sigA").unwrap());
        assert!(db.mark_copied_sig("sigB").unwrap());
    }

    #[test]
    fn vault_column_is_owner_and_cycle_boundary_works() {
        let db = mem_db();
        let owner = "OwnerBase58Address";
        db.upsert_vault(owner, "PdaBase58", None).unwrap();
        let mk = |side: &str, sig: &str, qty: u64, sol: u64| FillRow {
            leader_sig: "L".into(),
            vault: owner.into(),
            sid: 1,
            mint: "M".into(),
            side: side.into(),
            leader_fill: 1.0,
            our_fill: 1.0,
            qty,
            sol_amount: sol,
            latency_ms: 400,
            fidelity_bps: 10,
            to_collector: 0,
            to_referrer: 0,
            sig: Some(sig.into()),
            slot_delta: 1,
            status: "LANDED".into(),
            ts: now_ts(),
        };
        db.insert_fill(&mk("BUY", "s1", 100, 1_000)).unwrap();
        db.insert_fill(&mk("SELL", "s2", 100, 1_200)).unwrap();
        db.insert_completed_trade(owner, 1, "M", "SYN", 0, 1, 0.000001, 20.0, 200, 412, "s1", "s2")
            .unwrap();
        let boundary = db.last_cycle_boundary(owner, 1, "M").unwrap();
        assert_eq!(boundary, 2);
        db.insert_fill(&mk("BUY", "s3", 50, 500)).unwrap();
        let cycle = db.landed_fills_after(owner, 1, "M", boundary).unwrap();
        assert_eq!(cycle.len(), 1);
        assert_eq!(cycle[0].sig.as_deref(), Some("s3"));
    }

    #[test]
    fn landed_flow_signs() {
        let db = mem_db();
        let f = FillRow {
            leader_sig: "L".into(),
            vault: "O".into(),
            sid: 1,
            mint: "M".into(),
            side: "SELL".into(),
            leader_fill: 1.0,
            our_fill: 1.0,
            qty: 10,
            sol_amount: 1_000,
            latency_ms: 1,
            fidelity_bps: 0,
            to_collector: 100,
            to_referrer: 25,
            sig: Some("x".into()),
            slot_delta: 1,
            status: "LANDED".into(),
            ts: now_ts(),
        };
        db.insert_fill(&f).unwrap();
        let mut b = f.clone();
        b.side = "BUY".into();
        b.sol_amount = 300;
        b.to_collector = 0;
        b.to_referrer = 0;
        b.sig = Some("y".into());
        db.insert_fill(&b).unwrap();
        // sell credit 875 − buy 300 = 575
        assert_eq!(db.landed_flow_since("O", 0).unwrap(), 575);
    }
}

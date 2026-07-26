//! Shared engine types.

use solana_sdk::pubkey::Pubkey;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

impl Side {
    pub fn as_str(&self) -> &'static str {
        match self {
            Side::Buy => "BUY",
            Side::Sell => "SELL",
        }
    }
}

/// Output of extract.rs — one classified leader fill (PRD §4.2).
#[derive(Debug, Clone)]
pub struct LeaderFill {
    pub leader: Pubkey,
    pub sid: u16,
    pub sig: String,
    pub slot: u64,
    /// Leader block time, unix seconds (0 when RPC omitted it).
    pub ts: i64,
    /// Engine wall-clock ms when the leader tx was detected — the start of the
    /// latency measurement (fills.latency_ms; completed_trades.matched_ms is
    /// the exit fill's latency).
    pub detect_ms: i64,
    pub side: Side,
    pub mint: Pubkey,
    /// Signed lamport delta on the leader (negative on buys), fee-adjusted.
    pub sol_delta: i128,
    /// Signed raw-token delta for `mint` across leader-owned accounts.
    pub token_delta: i128,
    /// |sol_delta| / |token_delta| — lamports per raw token unit.
    pub leader_fill_price: f64,
    pub leader_pre_qty: u64,
    pub leader_post_qty: u64,
}

impl LeaderFill {
    pub fn leader_notional_lamports(&self) -> u64 {
        self.sol_delta.unsigned_abs().min(u64::MAX as u128) as u64
    }
    pub fn leader_token_qty(&self) -> u64 {
        self.token_delta.unsigned_abs().min(u64::MAX as u128) as u64
    }
}

#[derive(Debug, Clone, Copy)]
pub struct PoolReserves {
    pub pool: Pubkey,
    pub sol_reserve: u64,
    pub token_reserve: u64,
}

impl PoolReserves {
    /// Marginal price, lamports per raw token unit.
    pub fn price(&self) -> f64 {
        if self.token_reserve == 0 {
            return f64::INFINITY;
        }
        self.sol_reserve as f64 / self.token_reserve as f64
    }
}

/// One per-vault copy order produced by fan-out.
#[derive(Debug, Clone)]
pub struct CopyJob {
    /// Originating leader fill; synthetic for exit sweeps.
    pub fill: Arc<LeaderFill>,
    pub sid: u16,
    pub vault_owner: Pubkey,
    pub vault_pda: Pubkey,
    pub referrer: Option<Pubkey>,
    pub side: Side,
    pub mint: Pubkey,
    /// buys: lamports in; sells: token qty in.
    pub amount_in: u64,
    /// True for exit-request / pause-resume sweeps: skip chase guard,
    /// never skipped or scaled (CLAUDE.md hard rule holds for all sells).
    pub priority_exit: bool,
}

/// Fill statuses (INTERFACES.md §5 fills.status).
pub mod status {
    pub const LANDED: &str = "LANDED";
    pub const MISSED_CHASE: &str = "MISSED_CHASE";
    pub const MISSED_SLOT: &str = "MISSED_SLOT";
    pub const SKIP_DUST: &str = "SKIP_DUST";
    pub const TRAPPED: &str = "TRAPPED";
    pub const FAILED: &str = "FAILED";
}

pub fn now_ts() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

//! Account layouts — field order is FROZEN by INTERFACES.md §1 and mirrored by
//! the manual decoders in services/engine/src/accounts.rs. Do not reorder.

use anchor_lang::prelude::*;

pub const MIN_RESERVE_LAMPORTS: u64 = 10_000_000; // 0.01 SOL (rent buffer; no funding minimum — user directive 2026-08-04)
pub const MIN_ALLOCATION_LAMPORTS: u64 = 1_000_000; // 0.001 SOL — effectively no minimum (tester-friendly, user directive 2026-08-04)
pub const MAX_EXECUTORS: usize = 4;
pub const SECONDS_PER_DAY: i64 = 86_400;

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub fee_collector: Pubkey,
    pub rex_mint: Pubkey,
    pub paused: bool,
    /// Pubkey::default() slot = empty (INTERFACES §1).
    pub executors: [Pubkey; MAX_EXECUTORS],
}

impl Config {
    pub fn is_executor(&self, k: &Pubkey) -> bool {
        *k != Pubkey::default() && self.executors.iter().any(|e| e == k)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Strategy {
    pub id: u16,
    pub leader: Pubkey,
    pub name: [u8; 32],
    pub risk_band: u8,
    pub max_aum: u64,
    pub current_aum: u64,
    pub active: bool,
    pub accepting: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub owner: Pubkey,
    /// Immutable after init (I7); != owner.
    pub referrer: Option<Pubkey>,
    pub bump: u8,
    pub min_reserve: u64, // = MIN_RESERVE_LAMPORTS at init
    /// 0 ⇒ auto: effective cap = 3 × alloc_total per UTC day.
    pub daily_cap: u64,
    pub daily_used: u64,
    pub day_epoch: u32, // unix_ts / 86400
    /// Σ allocation over active subs + floored (== deployed) allocations of
    /// exit-requested subs still unwinding.
    pub alloc_total: u64,
    /// Σ deployed (open cost basis) over all subs.
    pub deployed_total: u64,
    pub paused: bool, // blocks buys only (A5)
}

impl Vault {
    pub fn effective_daily_cap(&self) -> u64 {
        if self.daily_cap > 0 {
            self.daily_cap
        } else {
            self.alloc_total.saturating_mul(3)
        }
    }

    /// Undeployed allocation still backed by SOL in the vault.
    pub fn earmark(&self) -> u64 {
        self.alloc_total.saturating_sub(self.deployed_total)
    }

    pub fn roll_day(&mut self, now_unix: i64) {
        let epoch = (now_unix / SECONDS_PER_DAY) as u32;
        if epoch != self.day_epoch {
            self.day_epoch = epoch;
            self.daily_used = 0;
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Subscription {
    pub vault: Pubkey,
    pub sid: u16,
    pub allocation: u64,
    /// Open cost basis (lamports spent on open positions).
    pub deployed: u64,
    pub loss_carry: u64,
    pub active: bool,
    pub exit_requested: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub sub: Pubkey,
    pub mint: Pubkey,
    pub qty: u64,
    pub wac: u128, // ×1e9
}

#[account]
#[derive(InitSpace)]
pub struct Referral {
    pub referrer: Pubkey,
    /// Claimable lamports held on this PDA (A10). Claim zeroes it; rent stays.
    pub accrued: u64,
    pub lifetime_accrued: u64,
    pub claimed: u64,
}

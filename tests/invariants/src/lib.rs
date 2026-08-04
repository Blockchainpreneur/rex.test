//! Shared harness for the M1 invariant suite: PDAs, manual account decoders
//! (layouts frozen in INTERFACES §1/§3), instruction builders whose account
//! orders mirror the canonical composers (services/api/src/anchorIx.ts for
//! owner ixs, tools/synth/src/lib.ts for admin/test_amm ixs, INTERFACES §2 for
//! execute_copy), and a litesvm environment builder.
//!
//! The litesvm tests load the compiled programs from ../../target/deploy/ —
//! run `anchor build` before `cargo test -p invariants`.

pub mod decode;
pub mod env;
pub mod ix;
pub mod pda;

use solana_sdk::pubkey::Pubkey;
use std::str::FromStr;

pub const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
pub const MIN_RESERVE: u64 = 10_000_000; // 0.01 SOL (mirrors program state.rs)
pub const MIN_ALLOCATION: u64 = 250_000_000; // 0.25 SOL

pub fn rexfun_id() -> Pubkey {
    Pubkey::from_str("AnaAkEFCfU3BK4QnPq9PqkXLgK8ZhbQ1vFDbk4nuPPR2").unwrap()
}

pub fn test_amm_id() -> Pubkey {
    Pubkey::from_str("BaFepAr14EsgngXvXRqcYbkHNM3fjhobdwABTqyw8CBi").unwrap()
}

/// AMM constant-product quote (test_amm, zero fee): all floors.
pub fn amm_out(reserve_out: u64, amount_in: u64, reserve_in: u64) -> u64 {
    ((reserve_out as u128 * amount_in as u128) / (reserve_in as u128 + amount_in as u128)) as u64
}

pub fn sha256_8(preimage: &str) -> [u8; 8] {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(preimage.as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&h[..8]);
    d
}

pub fn ix_disc(name: &str) -> [u8; 8] {
    sha256_8(&format!("global:{name}"))
}

pub fn acc_disc(name: &str) -> [u8; 8] {
    sha256_8(&format!("account:{name}"))
}

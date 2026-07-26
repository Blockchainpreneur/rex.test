//! Pre-trade blocklist (PRD §9, <1 ms against cached state):
//!   - Token-2022 TransferHook / TransferFeeConfig / PermanentDelegate → reject
//!   - freeze authority non-null → reject unless allowlisted
//!   - pool liquidity < MIN_POOL_SOL (devnet scale of the 10-SOL floor) → reject
//!   - mint age < 30 s → reject + operator alert
//!
//! Registry mints (boot-created synth tokens + REXdev) are allowlisted for the
//! freeze-authority and age checks — they are known-good fixtures.

use anyhow::Result;
use solana_sdk::pubkey::Pubkey;
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Mutex;
use std::time::Instant;

use crate::chain::Chain;
use crate::config::TOKEN_2022_PROGRAM;

/// Token-2022 extension type codes we must reject (spl-token-2022 layout).
const EXT_TRANSFER_FEE_CONFIG: u16 = 1;
const EXT_PERMANENT_DELEGATE: u16 = 12;
const EXT_TRANSFER_HOOK: u16 = 14;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Reject(&'static str),
    /// Reject + operator alert (mint age < 30 s: a strategy buying these is a
    /// strategy bug — PRD §9).
    RejectAlert(&'static str),
}

pub struct Blocklist {
    /// mint → first time this engine saw it (age proxy on devnet).
    first_seen: Mutex<HashMap<Pubkey, Instant>>,
}

impl Blocklist {
    pub fn new() -> Self {
        Self { first_seen: Mutex::new(HashMap::new()) }
    }

    /// Scan a Token-2022 mint's TLV extension area for rejected extensions.
    /// Mint base layout is 82 bytes, padded to 165, byte 165 = account type,
    /// then TLV entries of (u16 type, u16 len, bytes).
    fn t22_has_rejected_extension(data: &[u8]) -> bool {
        if data.len() <= 166 {
            return false; // no extensions
        }
        let mut off = 166usize;
        while off + 4 <= data.len() {
            let ty = u16::from_le_bytes([data[off], data[off + 1]]);
            let len = u16::from_le_bytes([data[off + 2], data[off + 3]]) as usize;
            if matches!(ty, EXT_TRANSFER_FEE_CONFIG | EXT_PERMANENT_DELEGATE | EXT_TRANSFER_HOOK) {
                return true;
            }
            if ty == 0 {
                break; // uninitialized padding
            }
            off += 4 + len;
        }
        false
    }

    /// Full pre-buy check. Sells are NEVER blocklisted — exits always run
    /// (CLAUDE.md hard rule); callers must only gate buys on this.
    pub async fn check_buy(&self, chain: &Chain, mint: &Pubkey) -> Result<Verdict> {
        let allowlisted =
            chain.registry.mint_symbols.contains_key(mint) || *mint == chain.cfg.rex_mint;

        // Mint age (first-seen proxy; registry mints exempt).
        if !allowlisted {
            let mut seen = self.first_seen.lock().expect("blocklist mutex");
            let first = *seen.entry(*mint).or_insert_with(Instant::now);
            if first.elapsed().as_secs() < 30 {
                return Ok(Verdict::RejectAlert("mint_age_lt_30s"));
            }
        }

        // Mint program + extensions + freeze authority.
        let Some((owner_program, data)) = chain.mint_account(mint).await? else {
            return Ok(Verdict::Reject("mint_not_found"));
        };
        let t22 = Pubkey::from_str(TOKEN_2022_PROGRAM).expect("const pubkey");
        if owner_program == t22 && Self::t22_has_rejected_extension(&data) {
            return Ok(Verdict::Reject("token2022_rejected_extension"));
        }
        if !allowlisted {
            if let Ok(m) = crate::accounts::decode_spl_mint(&data) {
                if m.freeze_authority.is_some() {
                    return Ok(Verdict::Reject("freeze_authority_set"));
                }
            }
        }

        // Pool liquidity floor (devnet: MIN_POOL_SOL replaces the 10-SOL floor).
        let pool = chain.pool(mint).await?;
        if pool.sol_reserve < chain.cfg.min_pool_lamports {
            return Ok(Verdict::Reject("pool_liquidity_below_floor"));
        }

        Ok(Verdict::Allow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mint_with_ext(ext_type: u16) -> Vec<u8> {
        let mut d = vec![0u8; 165];
        d.push(1); // account type = Mint
        d.extend_from_slice(&ext_type.to_le_bytes());
        d.extend_from_slice(&4u16.to_le_bytes());
        d.extend_from_slice(&[0u8; 4]);
        d
    }

    #[test]
    fn detects_rejected_extensions() {
        assert!(Blocklist::t22_has_rejected_extension(&mint_with_ext(EXT_TRANSFER_HOOK)));
        assert!(Blocklist::t22_has_rejected_extension(&mint_with_ext(EXT_PERMANENT_DELEGATE)));
        assert!(Blocklist::t22_has_rejected_extension(&mint_with_ext(EXT_TRANSFER_FEE_CONFIG)));
        // benign extension (e.g. type 3 = mint close authority) passes
        assert!(!Blocklist::t22_has_rejected_extension(&mint_with_ext(3)));
        // classic 82-byte mint: no extension area
        assert!(!Blocklist::t22_has_rejected_extension(&vec![0u8; 82]));
    }
}

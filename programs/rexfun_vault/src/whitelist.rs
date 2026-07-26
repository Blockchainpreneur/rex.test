//! CPI whitelist — PRD §3.3.2 / INTERFACES §2.
//! Mainnet venues as consts; `test_amm` admitted ONLY under the `devnet`
//! feature (I8): a `--no-default-features` build provably contains no
//! TEST_AMM id (negative test in tests/invariants, cfg(not(devnet))).

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::pubkey::pubkey;

pub const JUPITER_V6: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
pub const PUMP_FUN_CURVE: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
pub const PUMPSWAP: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
pub const RAYDIUM_AMM_V4: Pubkey = pubkey!("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
pub const RAYDIUM_CPMM: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const RAYDIUM_CLMM: Pubkey = pubkey!("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
pub const METEORA_DLMM: Pubkey = pubkey!("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
pub const METEORA_DAMM_V2: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
pub const ORCA_WHIRLPOOL: Pubkey = pubkey!("whirLpVmxo9tBFVvrLcNvVfBrGRXVpDmwSNr9PmYcBM");

#[cfg(feature = "devnet")]
pub const TEST_AMM: Pubkey = pubkey!("BaFepAr14EsgngXvXRqcYbkHNM3fjhobdwABTqyw8CBi");

pub const MAINNET_WHITELIST: [Pubkey; 9] = [
    JUPITER_V6,
    PUMP_FUN_CURVE,
    PUMPSWAP,
    RAYDIUM_AMM_V4,
    RAYDIUM_CPMM,
    RAYDIUM_CLMM,
    METEORA_DLMM,
    METEORA_DAMM_V2,
    ORCA_WHIRLPOOL,
];

pub fn is_whitelisted(k: &Pubkey) -> bool {
    #[cfg(feature = "devnet")]
    if *k == TEST_AMM {
        return true;
    }
    MAINNET_WHITELIST.iter().any(|w| w == k)
}

/// True only for the devnet fixture AMM (used to gate the buy-side SOL prepay
/// and the directly-composed swap ABI). Always false on mainnet builds.
pub fn is_test_amm(k: &Pubkey) -> bool {
    #[cfg(feature = "devnet")]
    {
        return *k == TEST_AMM;
    }
    #[cfg(not(feature = "devnet"))]
    {
        let _ = k;
        false
    }
}

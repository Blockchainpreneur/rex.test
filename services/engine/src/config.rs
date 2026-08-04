//! Engine configuration — loaded from the root `.env.local` written by `pnpm boot`
//! (INTERFACES.md §4) plus `.keys/strategies.json`.

use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use solana_sdk::pubkey::Pubkey;
use std::collections::HashMap;
use std::path::PathBuf;
use std::str::FromStr;

pub const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
/// PRD §2.3 — buys below this are skipped with a SKIP_DUST fill row.
/// Env-tunable (DUST_FLOOR_LAMPORTS) so tiny tester wallets still copy;
/// default keeps the mainnet-conservative 0.02 SOL.
pub static DUST_FLOOR_LAMPORTS: std::sync::LazyLock<u64> = std::sync::LazyLock::new(|| {
    std::env::var("DUST_FLOOR_LAMPORTS").ok().and_then(|v| v.parse().ok()).unwrap_or(20_000_000)
});
/// PRD §4.2 — leader deltas below this are discarded (dust / phantom-copy trap).
pub const EXTRACT_MIN_SOL_DELTA: u64 = 10_000_000; // 0.01 SOL
/// PRD §4.3 — impact cap for buy fan-out, bps of pool SOL reserve.
pub const IMPACT_CAP_BPS: u64 = 200;
/// PRD §4.3 — chase guard: abort buy if live quote > leader_fill × 1.03.
pub const CHASE_GUARD_NUM: u64 = 103;
pub const CHASE_GUARD_DEN: u64 = 100;
/// PRD §4.5 — min_out slippage: buys 200 bps, sells 500 bps.
pub const BUY_SLIPPAGE_BPS: u64 = 200;
pub const SELL_SLIPPAGE_BPS: u64 = 500;
/// PRD §2.3 — leader exit ≥98% → mirror sells 100%.
pub const FULL_EXIT_BPS: u64 = 9_800;
/// send.rs — CU handling (PRD §4.4).
pub const CU_LIMIT_CAP: u32 = 400_000;
pub const CU_PRICE_FLOOR_BUY: u64 = 100_000; // µlamports
pub const CU_PRICE_FLOOR_SELL: u64 = 250_000; // µlamports
pub const BLOCKHASH_CACHE_MS: u64 = 400;
pub const REBROADCAST_INTERVAL_MS: u64 = 200;
/// Devnet slot-time approximation (~400ms/slot); PRD §4.8 marks devnet latency informational.
pub const SLOT_MS: u64 = 400;
/// Leader equity cache TTL (PRD §2.3).
pub const EQUITY_CACHE_MS: u64 = 10_000;

pub const WSOL_MINT: &str = "So11111111111111111111111111111111111111112";
pub const SPL_TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const TOKEN_2022_PROGRAM: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
pub const ATA_PROGRAM: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
pub const SYSTEM_PROGRAM: &str = "11111111111111111111111111111111";

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub repo_root: PathBuf,
    pub network: String,
    pub rpc_http_url: String,
    pub rpc_ws_url: String,
    pub program_id: Pubkey,
    pub test_amm_id: Pubkey,
    pub rex_mint: Pubkey,
    pub fee_collector: Pubkey,
    pub executor_key_path: PathBuf,
    pub db_path: PathBuf,
    pub copy_cap_usd: f64,
    /// Funding split v2 (§2.4b): fraction of cumulative net deposits that
    /// auto-converts to REX (default 50%). Env REX_SPLIT_BPS.
    pub rex_split: f64,
    pub perf_bps: u64,
    pub referral_bps: u64,
    pub sol_price_usd: f64,
    pub min_pool_lamports: u64,
}

fn req(name: &str) -> Result<String> {
    std::env::var(name).with_context(|| format!("missing required env var {name} (written by pnpm boot into .env.local)"))
}

fn req_pubkey(name: &str) -> Result<Pubkey> {
    let v = req(name)?;
    Pubkey::from_str(v.trim()).with_context(|| format!("env var {name} is not a valid pubkey: {v}"))
}

fn opt_f64(name: &str, default: f64) -> Result<f64> {
    match std::env::var(name) {
        Ok(v) => v.trim().parse::<f64>().with_context(|| format!("env var {name} is not a number: {v}")),
        Err(_) => Ok(default),
    }
}

impl EngineConfig {
    /// Loads `.env.local` (searching upward from cwd) and builds the config.
    pub fn load() -> Result<Self> {
        // dotenvy::from_filename searches the current dir then parents.
        let env_path = dotenvy::from_filename(".env.local")
            .context(".env.local not found (run `pnpm boot` first)")?;
        let repo_root = env_path
            .parent()
            .ok_or_else(|| anyhow!(".env.local has no parent directory"))?
            .to_path_buf();

        let network = std::env::var("NETWORK").unwrap_or_else(|_| "devnet".to_string());
        if network == "mainnet" && std::env::var("MAINNET_CONFIRM").as_deref() != Ok("1") {
            return Err(anyhow!(
                "NETWORK=mainnet requires MAINNET_CONFIRM=1 (CLAUDE.md hard rule); refusing to start"
            ));
        }

        let min_pool_sol = opt_f64("MIN_POOL_SOL", 0.25)?;
        let cfg = Self {
            network,
            rpc_http_url: req("RPC_HTTP_URL")?,
            rpc_ws_url: req("RPC_WS_URL")?,
            program_id: req_pubkey("PROGRAM_ID")?,
            test_amm_id: req_pubkey("TEST_AMM_ID")?,
            rex_mint: req_pubkey("REX_MINT")?,
            fee_collector: req_pubkey("FEE_COLLECTOR_PUBKEY")?,
            executor_key_path: repo_root.join(req("EXECUTOR_KEY")?),
            db_path: repo_root.join(std::env::var("DB_PATH").unwrap_or_else(|_| "data/rex.db".into())),
            copy_cap_usd: opt_f64("COPY_CAP_USD", 750.0)?,
            rex_split: opt_f64("REX_SPLIT_BPS", 5000.0)? / 10_000.0,
            perf_bps: opt_f64("PERF_BPS", 3000.0)? as u64,
            referral_bps: opt_f64("REFERRAL_BPS", 500.0)? as u64,
            sol_price_usd: opt_f64("SOL_PRICE_USD", 150.0)?,
            min_pool_lamports: (min_pool_sol * LAMPORTS_PER_SOL as f64) as u64,
            repo_root,
        };
        Ok(cfg)
    }
}

// ---- .keys/strategies.json (INTERFACES.md §4) ----

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrategyEntry {
    pub sid: u16,
    pub leader: String,
    pub name: String,
    pub risk_band: u8,
    #[serde(default)]
    pub keyfile: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintEntry {
    pub mint: String,
    pub symbol: String,
    #[serde(default)]
    pub pool: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrategiesFile {
    pub rex_mint: String,
    pub strategies: Vec<StrategyEntry>,
    pub mints: Vec<MintEntry>,
}

#[derive(Debug, Clone)]
pub struct Registry {
    pub raw: StrategiesFile,
    /// leader pubkey → sid
    pub leader_to_sid: HashMap<Pubkey, u16>,
    /// sid → leader pubkey
    pub sid_to_leader: HashMap<u16, Pubkey>,
    /// sid → strategy name
    pub sid_to_name: HashMap<u16, String>,
    /// mint pubkey → symbol
    pub mint_symbols: HashMap<Pubkey, String>,
    /// all tradeable synth mints (excludes REX; REX never enters strategy accounting — I6)
    pub trade_mints: Vec<Pubkey>,
}

impl Registry {
    pub fn load(cfg: &EngineConfig) -> Result<Self> {
        let path = cfg.repo_root.join(".keys/strategies.json");
        let raw: StrategiesFile = serde_json::from_str(
            &std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?,
        )
        .with_context(|| format!("parsing {}", path.display()))?;

        let mut leader_to_sid = HashMap::new();
        let mut sid_to_leader = HashMap::new();
        let mut sid_to_name = HashMap::new();
        for s in &raw.strategies {
            let leader = Pubkey::from_str(&s.leader)
                .with_context(|| format!("strategies.json: bad leader pubkey for sid {}", s.sid))?;
            leader_to_sid.insert(leader, s.sid);
            sid_to_leader.insert(s.sid, leader);
            sid_to_name.insert(s.sid, s.name.clone());
        }
        let mut mint_symbols = HashMap::new();
        let mut trade_mints = Vec::new();
        let rex = Pubkey::from_str(&raw.rex_mint).context("strategies.json: bad rexMint")?;
        for m in &raw.mints {
            let mint = Pubkey::from_str(&m.mint)
                .with_context(|| format!("strategies.json: bad mint {}", m.mint))?;
            mint_symbols.insert(mint, m.symbol.clone());
            if mint != rex {
                trade_mints.push(mint);
            }
        }
        Ok(Self { raw, leader_to_sid, sid_to_leader, sid_to_name, mint_symbols, trade_mints })
    }

    pub fn symbol_for(&self, mint: &Pubkey) -> String {
        self.mint_symbols.get(mint).cloned().unwrap_or_else(|| {
            let s = mint.to_string();
            format!("{}…", &s[..4.min(s.len())])
        })
    }
}

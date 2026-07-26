//! Cached on-chain state access: Config, Strategy, Vault/Subscription/Position
//! snapshots (getProgramAccounts by Anchor discriminator), test_amm pool
//! reserves, and the 10 s leader-equity cache (PRD §2.3).

use anyhow::{anyhow, Context, Result};
use solana_account_decoder::UiAccountEncoding;
use solana_client::rpc_config::{RpcAccountInfoConfig, RpcProgramAccountsConfig};
use solana_client::rpc_filter::{Memcmp, RpcFilterType};
use solana_commitment_config::CommitmentConfig;
use solana_sdk::pubkey::Pubkey;
use spl_associated_token_account::get_associated_token_address;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

use crate::accounts::{
    self, account_discriminator, config_pda, decode_config, decode_pool, decode_position,
    decode_strategy, decode_subscription, decode_vault, pool_pda, strategy_pda, vault_pda,
    ConfigAcc, PoolAcc, PositionAcc, StrategyAcc, SubscriptionAcc, VaultAcc,
};
use crate::config::{EngineConfig, EQUITY_CACHE_MS, Registry};
use crate::rpc::Rpc;

const CONFIG_TTL: Duration = Duration::from_secs(5);
const STRATEGY_TTL: Duration = Duration::from_secs(10);
const POOL_TTL: Duration = Duration::from_millis(1_000);

struct Cached<T> {
    value: T,
    at: Instant,
}

pub struct Chain {
    pub rpc: Arc<Rpc>,
    pub cfg: EngineConfig,
    pub registry: Registry,
    config: Mutex<Option<Cached<ConfigAcc>>>,
    strategies: Mutex<HashMap<u16, Cached<StrategyAcc>>>,
    pools: Mutex<HashMap<Pubkey, Cached<PoolAcc>>>,
    equity: Mutex<HashMap<Pubkey, Cached<u64>>>,
}

impl Chain {
    pub fn new(rpc: Arc<Rpc>, cfg: EngineConfig, registry: Registry) -> Self {
        Self {
            rpc,
            cfg,
            registry,
            config: Mutex::new(None),
            strategies: Mutex::new(HashMap::new()),
            pools: Mutex::new(HashMap::new()),
            equity: Mutex::new(HashMap::new()),
        }
    }

    async fn fetch_account(&self, key: &Pubkey) -> Result<Option<Vec<u8>>> {
        let key = *key;
        let resp = self
            .rpc
            .retry("get_account", || {
                self.rpc
                    .client
                    .get_account_with_commitment(&key, CommitmentConfig::confirmed())
            })
            .await?;
        Ok(resp.value.map(|a| a.data))
    }

    // ---- Config / Strategy ----------------------------------------------

    pub async fn config_acc(&self) -> Result<ConfigAcc> {
        {
            let guard = self.config.lock().await;
            if let Some(c) = guard.as_ref() {
                if c.at.elapsed() < CONFIG_TTL {
                    return Ok(c.value.clone());
                }
            }
        }
        let pda = config_pda(&self.cfg.program_id);
        let data = self
            .fetch_account(&pda)
            .await?
            .ok_or_else(|| anyhow!("Config PDA {pda} not found (run pnpm boot)"))?;
        let acc = decode_config(&data)?;
        *self.config.lock().await = Some(Cached { value: acc.clone(), at: Instant::now() });
        Ok(acc)
    }

    pub async fn strategy(&self, sid: u16) -> Result<StrategyAcc> {
        {
            let guard = self.strategies.lock().await;
            if let Some(c) = guard.get(&sid) {
                if c.at.elapsed() < STRATEGY_TTL {
                    return Ok(c.value.clone());
                }
            }
        }
        let pda = strategy_pda(&self.cfg.program_id, sid);
        let data = self
            .fetch_account(&pda)
            .await?
            .ok_or_else(|| anyhow!("Strategy {sid} PDA {pda} not found"))?;
        let acc = decode_strategy(&data)?;
        self.strategies
            .lock()
            .await
            .insert(sid, Cached { value: acc.clone(), at: Instant::now() });
        Ok(acc)
    }

    // ---- pools -----------------------------------------------------------

    pub async fn pool(&self, mint: &Pubkey) -> Result<PoolAcc> {
        {
            let guard = self.pools.lock().await;
            if let Some(c) = guard.get(mint) {
                if c.at.elapsed() < POOL_TTL {
                    return Ok(c.value);
                }
            }
        }
        let pda = pool_pda(&self.cfg.test_amm_id, mint);
        let data = self
            .fetch_account(&pda)
            .await?
            .ok_or_else(|| anyhow!("test_amm pool for mint {mint} not found"))?;
        let acc = decode_pool(&data)?;
        self.pools.lock().await.insert(*mint, Cached { value: acc, at: Instant::now() });
        Ok(acc)
    }

    /// Marginal pool price, lamports per raw token unit.
    pub async fn pool_price(&self, mint: &Pubkey) -> Result<f64> {
        let p = self.pool(mint).await?;
        if p.token_reserve == 0 {
            return Err(anyhow!("pool for {mint} has zero token reserve"));
        }
        Ok(p.sol_reserve as f64 / p.token_reserve as f64)
    }

    // ---- vault-side accounts --------------------------------------------

    pub fn vault_pda_for(&self, owner: &Pubkey) -> Pubkey {
        vault_pda(&self.cfg.program_id, owner)
    }

    pub async fn vault(&self, owner: &Pubkey) -> Result<Option<VaultAcc>> {
        let pda = self.vault_pda_for(owner);
        match self.fetch_account(&pda).await? {
            Some(d) => Ok(Some(decode_vault(&d)?)),
            None => Ok(None),
        }
    }

    pub async fn vault_lamports(&self, owner: &Pubkey) -> Result<u64> {
        let pda = self.vault_pda_for(owner);
        self.rpc
            .retry("get_balance", || self.rpc.client.get_balance(&pda))
            .await
    }

    pub async fn subscription(&self, owner: &Pubkey, sid: u16) -> Result<Option<SubscriptionAcc>> {
        let vault = self.vault_pda_for(owner);
        let pda = accounts::subscription_pda(&self.cfg.program_id, &vault, sid);
        match self.fetch_account(&pda).await? {
            Some(d) => Ok(Some(decode_subscription(&d)?)),
            None => Ok(None),
        }
    }

    pub async fn position(&self, owner: &Pubkey, sid: u16, mint: &Pubkey) -> Result<Option<PositionAcc>> {
        let vault = self.vault_pda_for(owner);
        let sub = accounts::subscription_pda(&self.cfg.program_id, &vault, sid);
        let pda = accounts::position_pda(&self.cfg.program_id, &sub, mint);
        match self.fetch_account(&pda).await? {
            Some(d) => Ok(Some(decode_position(&d)?)),
            None => Ok(None),
        }
    }

    async fn program_accounts(&self, disc_name: &str) -> Result<Vec<(Pubkey, u64, Vec<u8>)>> {
        let disc = account_discriminator(disc_name).to_vec();
        let program_id = self.cfg.program_id;
        let cfg = RpcProgramAccountsConfig {
            filters: Some(vec![RpcFilterType::Memcmp(Memcmp::new_raw_bytes(0, disc))]),
            account_config: RpcAccountInfoConfig {
                encoding: Some(UiAccountEncoding::Base64),
                commitment: Some(CommitmentConfig::confirmed()),
                ..Default::default()
            },
            ..Default::default()
        };
        let accounts = self
            .rpc
            .retry("get_program_accounts", || {
                self.rpc
                    .client
                    .get_program_ui_accounts_with_config(&program_id, cfg.clone())
            })
            .await
            .with_context(|| format!("GPA for {disc_name}"))?;
        // rpc-client 4.x returns UiAccount; Base64 encoding above makes decode infallible.
        Ok(accounts
            .into_iter()
            .filter_map(|(k, a)| a.data.decode().map(|d| (k, a.lamports, d)))
            .collect())
    }

    /// All Vault PDAs (pda, lamports, decoded).
    pub async fn all_vaults(&self) -> Result<Vec<(Pubkey, u64, VaultAcc)>> {
        let raw = self.program_accounts("Vault").await?;
        let mut out = Vec::with_capacity(raw.len());
        for (pda, lamports, data) in raw {
            out.push((pda, lamports, decode_vault(&data)?));
        }
        Ok(out)
    }

    pub async fn all_subscriptions(&self) -> Result<Vec<(Pubkey, SubscriptionAcc)>> {
        let raw = self.program_accounts("Subscription").await?;
        let mut out = Vec::with_capacity(raw.len());
        for (pda, _lamports, data) in raw {
            out.push((pda, decode_subscription(&data)?));
        }
        Ok(out)
    }

    pub async fn all_positions(&self) -> Result<Vec<(Pubkey, PositionAcc)>> {
        let raw = self.program_accounts("Position").await?;
        let mut out = Vec::with_capacity(raw.len());
        for (pda, _lamports, data) in raw {
            out.push((pda, decode_position(&data)?));
        }
        Ok(out)
    }

    // ---- token balances --------------------------------------------------

    pub async fn ata_balance(&self, owner: &Pubkey, mint: &Pubkey) -> Result<u64> {
        let ata = get_associated_token_address(owner, mint);
        match self.fetch_account(&ata).await? {
            Some(d) => Ok(accounts::decode_spl_token_account(&d)?.amount),
            None => Ok(0),
        }
    }

    pub async fn mint_account(&self, mint: &Pubkey) -> Result<Option<(Pubkey, Vec<u8>)>> {
        let key = *mint;
        let resp = self
            .rpc
            .retry("get_account_mint", || {
                self.rpc
                    .client
                    .get_account_with_commitment(&key, CommitmentConfig::confirmed())
            })
            .await?;
        Ok(resp.value.map(|a| (a.owner, a.data)))
    }

    // ---- leader equity (PRD §2.3, cached 10 s) ---------------------------

    /// leader_equity = leader SOL + Σ(leader ATA qty × pool price), lamports.
    pub async fn leader_equity(&self, leader: &Pubkey) -> Result<u64> {
        {
            let guard = self.equity.lock().await;
            if let Some(c) = guard.get(leader) {
                if c.at.elapsed() < Duration::from_millis(EQUITY_CACHE_MS) {
                    return Ok(c.value);
                }
            }
        }
        let leader_key = *leader;
        let sol = self
            .rpc
            .retry("get_balance_leader", || self.rpc.client.get_balance(&leader_key))
            .await?;
        let mut total = sol as f64;
        for mint in self.registry.trade_mints.clone() {
            let qty = self.ata_balance(&leader_key, &mint).await?;
            if qty > 0 {
                total += qty as f64 * self.pool_price(&mint).await?;
            }
        }
        let equity = total.max(0.0).min(u64::MAX as f64) as u64;
        self.equity
            .lock()
            .await
            .insert(leader_key, Cached { value: equity, at: Instant::now() });
        Ok(equity)
    }

    /// Leader's current raw-token balance for a mint (uncached; used for the
    /// "leader flat" check in the pause-resume sweep).
    pub async fn leader_token_qty(&self, leader: &Pubkey, mint: &Pubkey) -> Result<u64> {
        self.ata_balance(leader, mint).await
    }
}

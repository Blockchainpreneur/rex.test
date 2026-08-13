//! Ledger & reconciliation (PRD §5): on-chain PDAs are truth; the DB mirrors
//! them for the UI. Every 60 s per active vault: lamports + ATAs + Positions +
//! Subscriptions + Referrals → diff → on mismatch overwrite the DB and emit a
//! `LEDGER_DIVERGENCE` alert. Orphan ATAs are repaired from tx history.
//! Deposit/withdraw detection: balance change minus the engine's own landed
//! flow (fills + rex_conversions) — the residual is user money movement,
//! valued at the current SOL price into `vaults.cum_net_usd` (§2.4).
//!
//! Also here:
//!   - the 5 s exit watcher (unsubscribe → engine market-sells ≤ 5 s, A4)
//!   - the Config.paused resume sweep (positions whose leader exited during
//!     the halt get priority exits — A5)

use anyhow::Result;
use solana_sdk::pubkey::Pubkey;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::chain::Chain;
use crate::config::LAMPORTS_PER_SOL;
use crate::db::Db;
use crate::types::{now_ms, now_ts, CopyJob, LeaderFill, Side};

const RECONCILE_SECS: u64 = 60;
const EXIT_WATCH_SECS: u64 = 5;
/// Ignore lamport residuals below this (close_position rent refunds, etc.).
const RESIDUAL_FLOOR: i64 = 5_000_000; // 0.005 SOL; min deposit paths are ≥ 0.01
/// Orphan-ATA scan cap: beyond this vault count, skip the per-mint sweep and
/// log (devnet scale guard; the M4 gate runs well under it).
const ORPHAN_SCAN_MAX_VAULTS: usize = 40;

/// Synthetic leader fill used by sweep-driven exits (exit_requested,
/// resume-after-pause, honeypot retries route through exec directly).
fn synthetic_exit_fill(chain: &Chain, sid: u16, mint: &Pubkey, price: f64) -> Arc<LeaderFill> {
    let leader = chain.registry.sid_to_leader.get(&sid).copied().unwrap_or_default();
    Arc::new(LeaderFill {
        leader,
        sid,
        sig: format!("sweep-{sid}-{mint}-{}", now_ts()),
        slot: 0,
        ts: now_ts(),
        detect_ms: now_ms(),
        side: Side::Sell,
        mint: *mint,
        sol_delta: 0,
        token_delta: 0,
        leader_fill_price: price,
        leader_pre_qty: 0,
        leader_post_qty: 0,
    })
}

pub struct Reconciler {
    chain: Arc<Chain>,
    db: Arc<Db>,
    sells_tx: mpsc::Sender<CopyJob>,
    /// (owner, sid, mint) → last sweep enqueue, to avoid flooding the queue
    /// while an exit is in flight.
    recent_sweeps: tokio::sync::Mutex<HashMap<(String, u16, String), Instant>>,
}

impl Reconciler {
    pub fn new(chain: Arc<Chain>, db: Arc<Db>, sells_tx: mpsc::Sender<CopyJob>) -> Self {
        Self { chain, db, sells_tx, recent_sweeps: tokio::sync::Mutex::new(HashMap::new()) }
    }

    pub async fn run(self: Arc<Self>) {
        let exit_self = self.clone();
        tokio::spawn(async move {
            loop {
                if let Err(e) = exit_self.exit_watch_pass().await {
                    warn!(err = %e, "exit watcher pass failed");
                }
                tokio::time::sleep(Duration::from_secs(EXIT_WATCH_SECS)).await;
            }
        });
        loop {
            if let Err(e) = self.reconcile_pass().await {
                warn!(err = %e, "reconcile pass failed");
            }
            tokio::time::sleep(Duration::from_secs(RECONCILE_SECS)).await;
        }
    }

    async fn enqueue_exit(&self, owner: &Pubkey, sid: u16, mint: &Pubkey, qty: u64) -> Result<()> {
        let key = (owner.to_string(), sid, mint.to_string());
        {
            let mut recent = self.recent_sweeps.lock().await;
            if let Some(at) = recent.get(&key) {
                if at.elapsed() < Duration::from_secs(30) {
                    return Ok(());
                }
            }
            recent.insert(key, Instant::now());
        }
        let price = self.chain.pool_price(mint).await.unwrap_or(0.0);
        let referrer = self
            .db
            .vault_referrer(&owner.to_string())?
            .and_then(|s| Pubkey::from_str(&s).ok());
        let job = CopyJob {
            fill: synthetic_exit_fill(&self.chain, sid, mint, price),
            sid,
            vault_owner: *owner,
            vault_pda: self.chain.vault_pda_for(owner),
            referrer,
            side: Side::Sell,
            mint: *mint,
            amount_in: qty,
            priority_exit: true,
        };
        let _ = self.sells_tx.send(job).await;
        Ok(())
    }

    /// 5 s pass: any subscription with exit_requested (or inactive) holding
    /// open mirror positions gets a full priority exit — zero user signatures,
    /// nothing revealed (A4).
    async fn exit_watch_pass(&self) -> Result<()> {
        // pda→owner map from the vaults GPA.
        let vaults = self.chain.all_vaults().await?;
        let pda_owner: HashMap<Pubkey, Pubkey> =
            vaults.iter().map(|(pda, _, v)| (*pda, v.owner)).collect();
        // Fetched lazily on the first exit_requested sub: bulk-exit sizing must
        // come from CHAIN positions (§5: chain is truth) — a stale mirror row
        // must never size an exit. The mirror is repaired in passing.
        let mut chain_positions: Option<Vec<(Pubkey, crate::accounts::PositionAcc)>> = None;
        for (sub_pda, sub) in self.chain.all_subscriptions().await? {
            // This pass already holds every subscription — refresh the mirror
            // here too, so a fresh subscribe becomes copy-eligible in ≤5 s
            // instead of waiting for the 60 s §5 divergence sweep (whose
            // cadence is unchanged; it remains the deep reconciler).
            if let Some(owner) = pda_owner.get(&sub.vault) {
                self.db.upsert_subscription(
                    &owner.to_string(),
                    sub.sid,
                    sub.allocation,
                    sub.deployed,
                    sub.loss_carry,
                    sub.active,
                    sub.exit_requested,
                )?;
            }
            // ONLY exit_requested triggers the bulk exit (A4). A merely
            // inactive/toggled-off subscription pauses buys; exits keep
            // mirroring through normal sell fan-out (A5).
            if !sub.exit_requested {
                continue;
            }
            let Some(owner) = pda_owner.get(&sub.vault) else { continue };
            let owner_s = owner.to_string();
            if chain_positions.is_none() {
                chain_positions = Some(self.chain.all_positions().await?);
            }
            let all_pos = chain_positions.as_ref().unwrap();
            let mut on_chain_mints: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            for (_ppda, pos) in all_pos.iter().filter(|(_, p)| p.sub == sub_pda) {
                let mint_s = pos.mint.to_string();
                on_chain_mints.insert(mint_s.clone());
                // repair the mirror to chain truth before sizing the exit
                self.db.upsert_position(&owner_s, sub.sid, &mint_s, pos.qty, pos.wac)?;
                if pos.qty > 0 {
                    self.enqueue_exit(owner, sub.sid, &pos.mint, pos.qty).await?;
                }
            }
            // zero stale mirror ghosts (positions the chain no longer holds)
            for pos in self.db.positions_for_owner(&owner_s)? {
                if pos.sid == sub.sid && pos.qty > 0 && !on_chain_mints.contains(&pos.mint) {
                    self.db.upsert_position(&owner_s, sub.sid, &pos.mint, 0, 0)?;
                }
            }
        }
        Ok(())
    }

    async fn reconcile_pass(&self) -> Result<()> {
        let cfg_acc = self.chain.config_acc().await?;

        // Strategy registry mirror + daily metrics.
        for sid in self.chain.registry.sid_to_leader.keys().copied().collect::<Vec<_>>() {
            match self.chain.strategy(sid).await {
                Ok(s) => {
                    self.db.upsert_strategy(
                        s.id,
                        &s.leader.to_string(),
                        &s.name_str(),
                        s.risk_band,
                        s.max_aum,
                        s.current_aum,
                        s.active,
                        s.accepting,
                    )?;
                    self.db.refresh_metrics_daily(sid)?;
                }
                Err(e) => warn!(sid, err = %e, "strategy mirror refresh failed"),
            }
        }

        // Vaults: identity + deposit/withdraw bookkeeping.
        let vaults = self.chain.all_vaults().await?;
        let mut owner_by_pda: HashMap<Pubkey, Pubkey> = HashMap::new();
        for (pda, lamports, v) in &vaults {
            let owner_s = v.owner.to_string();
            owner_by_pda.insert(*pda, v.owner);
            self.db.upsert_vault(&owner_s, &pda.to_string(), v.referrer.map(|r| r.to_string()).as_deref())?;

            // expected = last + own landed flow − rex conversions since last pass.
            let kv_bal = format!("vault_lamports:{owner_s}");
            let kv_ts = format!("vault_lamports_ts:{owner_s}");
            let last: Option<i64> = self.db.kv_get(&kv_bal)?.and_then(|s| s.parse().ok());
            let last_ts: i64 = self
                .db
                .kv_get(&kv_ts)?
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if let Some(last) = last {
                let flow = self.db.landed_flow_since(&owner_s, last_ts)?;
                let rex = self.db.rex_lamports_since(&owner_s, last_ts)?;
                let expected = last + flow - rex;
                let residual = *lamports as i64 - expected;
                if residual.abs() >= RESIDUAL_FLOOR {
                    let usd = residual as f64 / LAMPORTS_PER_SOL as f64 * self.chain.cfg.sol_price_usd;
                    self.db.add_cum_net_usd(&owner_s, usd)?;
                    self.db.record_event(
                        if residual > 0 { "DEPOSIT_DETECTED" } else { "WITHDRAW_DETECTED" },
                        &serde_json::json!({ "vault": owner_s, "lamports": residual, "usd": usd }),
                    )?;
                }
            } else if *lamports as i64 >= RESIDUAL_FLOOR
                && self.db.vault_money(&owner_s)?.map_or(true, |m| m.cum_net_usd == 0.0)
                && !self.db.has_deposit_event(&owner_s)?
            {
                // First sighting of a vault the ledger has never credited:
                // deposit_init funds rent + reserve + free in ONE owner tx, so
                // the current balance minus our OWN landed flow (a fast first
                // copy-buy can land before this pass — its spend is not part
                // of the deposit) reconstructs the initial net deposit. Without
                // this, a new user's first deposit never reaches the §2.4b
                // split (REX + HL pool). Guarded on cum_net_usd == 0 so a kv
                // wipe can never double-count an already-credited vault.
                let flow = self.db.landed_flow_since(&owner_s, 0)?;
                let rex = self.db.rex_lamports_since(&owner_s, 0)?;
                let initial = *lamports as i64 - flow + rex;
                if initial >= RESIDUAL_FLOOR {
                    let usd = initial as f64 / LAMPORTS_PER_SOL as f64 * self.chain.cfg.sol_price_usd;
                    self.db.add_cum_net_usd(&owner_s, usd)?;
                    self.db.record_event(
                        "DEPOSIT_DETECTED",
                        &serde_json::json!({ "vault": owner_s, "lamports": initial, "usd": usd, "initial": true }),
                    )?;
                }
            }
            self.db.kv_set(&kv_bal, &lamports.to_string())?;
            self.db.kv_set(&kv_ts, &now_ts().to_string())?;

            // §2.4 REX-withdraw tracker (withdraw_rex — user directive
            // 2026-08-04: withdraws pay out in $REX): a net drop in the vault
            // ATA's REX between passes is owner-signed value leaving custody
            // with NO lamport residual, so the SOL tracker above can't see it.
            // Conversions only ADD REX; the withdraw_as_rex swap+deliver leg
            // is qty-neutral within its tx. Value the drop at the live pool
            // price and shrink cum_net + converted so both §2.4b split
            // targets re-equilibrate on the remaining stake. (A conversion
            // landing in the same 60 s window as a withdrawal understates the
            // drop by that conversion — dust-level on devnet, self-limiting.)
            let kv_rex = format!("vault_rex_qty:{owner_s}");
            let rex_qty = self
                .chain
                .ata_balance(pda, &self.chain.cfg.rex_mint)
                .await
                .unwrap_or(0);
            let last_rex: Option<u64> =
                self.db.kv_get(&kv_rex)?.and_then(|s| s.parse().ok());
            // Published for the API's aggregate `withdrawableLamports` (PRD
            // A9: aggregate lamports allowed; raw qty stays server-side).
            if let Ok(px) = self.chain.pool_price(&self.chain.cfg.rex_mint).await {
                let value_lamports = (rex_qty as f64 * px) as u64;
                self.db.kv_set(
                    &format!("vault_rex_lamports:{owner_s}"),
                    &value_lamports.to_string(),
                )?;
            }
            if let Some(last_rex) = last_rex {
                if rex_qty < last_rex {
                    let dropped = last_rex - rex_qty;
                    if let Ok(px) = self.chain.pool_price(&self.chain.cfg.rex_mint).await {
                        let usd = dropped as f64 * px / LAMPORTS_PER_SOL as f64
                            * self.chain.cfg.sol_price_usd;
                        if usd >= 0.01 {
                            self.db.add_cum_net_usd(&owner_s, -usd)?;
                            self.db.add_converted_usd(&owner_s, -usd)?;
                            self.db.record_event(
                                "REX_WITHDRAW_DETECTED",
                                &serde_json::json!({
                                    "vault": owner_s, "rexQty": dropped, "usd": usd
                                }),
                            )?;
                        }
                    }
                }
            }
            self.db.kv_set(&kv_rex, &rex_qty.to_string())?;
        }

        // Subscriptions mirror (keyed by OWNER — contract decision) + map for positions.
        let mut sub_pda_to_owner_sid: HashMap<Pubkey, (Pubkey, u16)> = HashMap::new();
        for (pda, sub) in self.chain.all_subscriptions().await? {
            let Some(owner) = owner_by_pda.get(&sub.vault) else { continue };
            sub_pda_to_owner_sid.insert(pda, (*owner, sub.sid));
            self.db.upsert_subscription(
                &owner.to_string(),
                sub.sid,
                sub.allocation,
                sub.deployed,
                sub.loss_carry,
                sub.active,
                sub.exit_requested,
            )?;
        }

        // Positions: chain vs mirror diff → overwrite + LEDGER_DIVERGENCE.
        let mut on_chain: HashSet<(String, u16, String)> = HashSet::new();
        for (_pda, pos) in self.chain.all_positions().await? {
            let Some((owner, sid)) = sub_pda_to_owner_sid.get(&pos.sub) else { continue };
            let owner_s = owner.to_string();
            let mint_s = pos.mint.to_string();
            on_chain.insert((owner_s.clone(), *sid, mint_s.clone()));
            let mirror = self.db.get_position(&owner_s, *sid, &mint_s)?;
            let diverged = match mirror {
                Some((q, w)) => q != pos.qty || w != pos.wac,
                None => pos.qty > 0,
            };
            if diverged {
                self.db.upsert_position(&owner_s, *sid, &mint_s, pos.qty, pos.wac)?;
                self.db.record_event(
                    "LEDGER_DIVERGENCE",
                    &serde_json::json!({
                        "kind": "position", "vault": owner_s, "sid": sid, "mint": mint_s,
                        "chain_qty": pos.qty, "chain_wac": pos.wac.to_string(),
                    }),
                )?;
            }
        }
        // Mirror rows the chain no longer has → drop (repair ≤ 60 s).
        for (pda, _, v) in &vaults {
            let owner_s = v.owner.to_string();
            for pos in self.db.positions_for_owner(&owner_s)? {
                if !on_chain.contains(&(owner_s.clone(), pos.sid, pos.mint.clone())) {
                    // Chain Position gone (closed while we were down): the
                    // sell landed without settlement — overwrite mirror.
                    self.db.delete_position(&owner_s, pos.sid, &pos.mint)?;
                    self.db.record_event(
                        "LEDGER_DIVERGENCE",
                        &serde_json::json!({
                            "kind": "stale_mirror_position", "vault": owner_s,
                            "sid": pos.sid, "mint": pos.mint,
                        }),
                    )?;
                }
            }
            let _ = pda;
        }

        // Orphan ATA repair: token balance with no Position → rebuild basis
        // from the engine's own fills history.
        if vaults.len() <= ORPHAN_SCAN_MAX_VAULTS {
            for (pda, _, v) in &vaults {
                let owner_s = v.owner.to_string();
                for mint in self.chain.registry.trade_mints.clone() {
                    let mint_s = mint.to_string();
                    let has_pos = on_chain
                        .iter()
                        .any(|(o, _, m)| *o == owner_s && *m == mint_s);
                    if has_pos {
                        continue;
                    }
                    let bal = self.chain.ata_balance(pda, &mint).await.unwrap_or(0);
                    if bal == 0 {
                        continue;
                    }
                    // Rebuild basis: net landed flow for the tuple across all sids.
                    self.repair_orphan(&owner_s, &mint_s, bal)?;
                }
            }
        } else {
            self.db.record_event(
                "OPS_ALERT",
                &serde_json::json!({
                    "kind": "orphan_scan_skipped", "vaults": vaults.len(),
                    "note": "beyond devnet orphan-scan cap; scale path is M6",
                }),
            )?;
        }

        // Referral assert (§5): lifetime_accrued == Σ engine-recorded accruals.
        self.referral_asserts(&vaults).await?;

        // A5 sweeps — PERIODIC, not edge-triggered: (a) leader flat + we still
        // hold → priority exit (catches sells lost to any race: pause windows,
        // buy-not-yet-settled fanout misses, RPC hiccups — retried every pass);
        // (b) drain sells that were halted while Config.paused.
        let kv = "config_paused_last";
        if !cfg_acc.paused {
            self.resume_sweep().await?;
            for (vault, sid, mint, qty) in self.db.take_pending_sells()? {
                let (Ok(owner), Ok(mint_pk)) = (Pubkey::from_str(&vault), Pubkey::from_str(&mint)) else {
                    self.db.delete_pending_sell(&vault, sid, &mint)?;
                    continue;
                };
                info!(vault = %vault, sid, mint = %mint, qty, "draining pause-halted sell");
                self.enqueue_exit(&owner, sid, &mint_pk, qty).await?;
                self.db.delete_pending_sell(&vault, sid, &mint)?;
            }
        }
        self.db.kv_set(kv, if cfg_acc.paused { "1" } else { "0" })?;
        Ok(())
    }

    fn repair_orphan(&self, owner_s: &str, mint_s: &str, chain_bal: u64) -> Result<()> {
        // Attribute to the sid with the most recent landed fill for the mint;
        // fall back to the first registry sid.
        let sid = self
            .db
            .last_fill_sid(owner_s, mint_s)?
            .or_else(|| self.chain.registry.sid_to_leader.keys().min().copied())
            .unwrap_or(1);
        let boundary = self.db.last_cycle_boundary(owner_s, sid, mint_s)?;
        let cycle = self.db.landed_fills_after(owner_s, sid, mint_s, boundary)?;
        let (mut qty, mut cost) = (0u64, 0u128);
        for f in &cycle {
            if f.side == "BUY" {
                qty += f.qty;
                cost += f.sol_amount as u128;
            } else {
                qty = qty.saturating_sub(f.qty);
            }
        }
        let wac = if qty > 0 {
            cost * crate::fee::WAC_SCALE / qty as u128
        } else if chain_bal > 0 {
            0 // no history at all: basis unknown, conservative zero (all proceeds taxable-checked on-chain anyway)
        } else {
            0
        };
        self.db.upsert_position(owner_s, sid, mint_s, chain_bal, wac)?;
        self.db.record_event(
            "ORPHAN_ATA_REPAIRED",
            &serde_json::json!({
                "vault": owner_s, "sid": sid, "mint": mint_s,
                "qty": chain_bal, "wac": wac.to_string(),
            }),
        )?;
        Ok(())
    }

    async fn referral_asserts(
        &self,
        vaults: &[(Pubkey, u64, crate::accounts::VaultAcc)],
    ) -> Result<()> {
        let mut referrers: HashSet<Pubkey> = HashSet::new();
        for (_, _, v) in vaults {
            if let Some(r) = v.referrer {
                referrers.insert(r);
            }
        }
        for referrer in referrers {
            let pda = crate::accounts::referral_pda(&self.chain.cfg.program_id, &referrer);
            let Ok(Some(data)) = self.chain_account(&pda).await else { continue };
            let Ok(acc) = crate::accounts::decode_referral(&data) else { continue };
            let expected_lifetime = self.db.referrer_accrual_sum(&referrer.to_string())?;
            if acc.lifetime_accrued != expected_lifetime {
                self.db.record_event(
                    "LEDGER_DIVERGENCE",
                    &serde_json::json!({
                        "kind": "referral_lifetime", "referrer": referrer.to_string(),
                        "chain": acc.lifetime_accrued, "engine": expected_lifetime,
                    }),
                )?;
            }
        }
        Ok(())
    }

    async fn chain_account(&self, key: &Pubkey) -> Result<Option<Vec<u8>>> {
        let key = *key;
        let resp = self
            .chain
            .rpc
            .retry("get_account_reconcile", || {
                self.chain.rpc.client.get_account_with_commitment(
                    &key,
                    solana_commitment_config::CommitmentConfig::confirmed(),
                )
            })
            .await?;
        Ok(resp.value.map(|a| a.data))
    }

    /// Positions whose leader is now flat but we still hold — the leader
    /// exited during the halt; exit them with priority (A5).
    async fn resume_sweep(&self) -> Result<()> {
        for owner_s in self.db.all_vault_owners()? {
            let Ok(owner) = Pubkey::from_str(&owner_s) else { continue };
            for pos in self.db.positions_for_owner(&owner_s)? {
                let Ok(mint) = Pubkey::from_str(&pos.mint) else { continue };
                let Some(leader) = self.chain.registry.sid_to_leader.get(&pos.sid) else { continue };
                // RPC error ≠ "leader holds": skip this position — the sweep
                // now runs every reconcile pass, so the next pass retries.
                let leader_qty = match self.chain.leader_token_qty(leader, &mint).await {
                    Ok(q) => q,
                    Err(_) => continue,
                };
                if leader_qty == 0 && pos.qty > 0 {
                    self.enqueue_exit(&owner, pos.sid, &mint, pos.qty).await?;
                }
            }
        }
        Ok(())
    }
}

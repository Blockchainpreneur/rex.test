//! Executor: consumes CopyJobs with ABSOLUTE sell preemption (biased select —
//! PRD §4.3d), runs the §4.5 guard/escalation ladder, settles landed fills
//! against the transaction meta (balance deltas, never CPI returns), keeps the
//! mirror tables current, writes `fills`, and closes round-trips into
//! `completed_trades` (engine writes there at position close ONLY).
//!
//! CONTRACT: `fills.vault` / `completed_trades.vault` = OWNER base58;
//! `completed_trades.matched_ms` = the measured latency of the EXIT fill.

use anyhow::{anyhow, Result};
use solana_sdk::signature::Keypair;
use solana_transaction_status::UiTransactionEncoding;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

use crate::blocklist::{Blocklist, Verdict};
use crate::chain::Chain;
use crate::db::{Db, FillRow};
use crate::fee::{self, PositionState};
use crate::route::{self, Build, BuiltTx};
use crate::send::{self, BlockhashCache, SendOutcome};
use crate::types::{now_ts, status, CopyJob, Side};

pub struct ExecCtx {
    pub chain: Arc<Chain>,
    pub db: Arc<Db>,
    pub executor: Arc<Keypair>,
    pub bhcache: Arc<BlockhashCache>,
    pub blocklist: Arc<Blocklist>,
    /// Handle back into the sell queue (honeypot exit retries, sweeps).
    pub sells_tx: mpsc::Sender<CopyJob>,
}

/// Main executor loop. Biased select: the sell queue is always drained before
/// any queued buy is considered (sell preemption absolute).
pub async fn run_executor(
    ctx: Arc<ExecCtx>,
    mut sells_rx: mpsc::Receiver<CopyJob>,
    mut buys_rx: mpsc::Receiver<CopyJob>,
) {
    loop {
        let job = tokio::select! {
            biased;
            j = sells_rx.recv() => j,
            j = buys_rx.recv() => j,
        };
        let Some(job) = job else {
            info!("job channels closed; executor stopping");
            return;
        };
        if let Err(e) = process(&ctx, &job).await {
            error!(vault = %job.vault_owner, sid = job.sid, side = ?job.side, err = %e, "copy job errored");
            let _ = ctx.db.record_event(
                "COPY_JOB_ERROR",
                &serde_json::json!({
                    "vault": job.vault_owner.to_string(),
                    "sid": job.sid,
                    "side": job.side.as_str(),
                    "err": e.to_string(),
                }),
            );
        }
    }
}

fn base_row(job: &CopyJob, st: &str) -> FillRow {
    FillRow {
        leader_sig: job.fill.sig.clone(),
        vault: job.vault_owner.to_string(),
        sid: job.sid,
        mint: job.mint.to_string(),
        side: job.side.as_str().to_string(),
        leader_fill: job.fill.leader_fill_price,
        our_fill: 0.0,
        qty: 0,
        sol_amount: match job.side {
            Side::Buy => job.amount_in,
            Side::Sell => 0,
        },
        latency_ms: 0,
        fidelity_bps: 0,
        to_collector: 0,
        to_referrer: 0,
        sig: None,
        slot_delta: 0,
        status: st.to_string(),
        ts: now_ts(),
    }
}

async fn process(ctx: &ExecCtx, job: &CopyJob) -> Result<()> {
    // Sells run under every pause EXCEPT Config.paused (A5 / CLAUDE.md).
    if job.side == Side::Sell {
        if ctx.chain.config_acc().await?.paused {
            // A5: pauses DEFER sells, never lose them. Persist the exact
            // halted qty — the reconcile drain re-enqueues it on unpause
            // (partial leader cuts included, not just leader-flat).
            ctx.db.add_pending_sell(
                &job.vault_owner.to_string(),
                job.sid,
                &job.mint.to_string(),
                job.amount_in,
            )?;
            ctx.db.record_event(
                "SELL_HALTED_CONFIG_PAUSED",
                &serde_json::json!({
                    "vault": job.vault_owner.to_string(),
                    "sid": job.sid, "mint": job.mint.to_string(),
                    "qty": job.amount_in,
                }),
            )?;
            return Ok(()); // reconcile drains pending_sells on unpause
        }
    } else {
        // Pre-trade blocklist — buys only; sells are never blocklisted.
        match ctx.blocklist.check_buy(&ctx.chain, &job.mint).await? {
            Verdict::Allow => {}
            Verdict::Reject(reason) => {
                let mut row = base_row(job, status::FAILED);
                row.latency_ms = crate::types::now_ms() - job.fill.detect_ms;
                ctx.db.insert_fill(&row)?;
                ctx.db.record_event(
                    "BLOCKLIST_REJECT",
                    &serde_json::json!({ "mint": job.mint.to_string(), "reason": reason }),
                )?;
                return Ok(());
            }
            Verdict::RejectAlert(reason) => {
                let mut row = base_row(job, status::FAILED);
                row.latency_ms = crate::types::now_ms() - job.fill.detect_ms;
                ctx.db.insert_fill(&row)?;
                ctx.db.record_event(
                    "OPS_ALERT",
                    &serde_json::json!({
                        "kind": "blocklist", "mint": job.mint.to_string(), "reason": reason,
                    }),
                )?;
                return Ok(());
            }
        }
    }

    // Attempt 1: build (chase-checked) + 3-slot window.
    let built = match route::build_copy_tx(job, &ctx.chain, &ctx.db, &ctx.executor, &ctx.bhcache, 1).await? {
        Build::ChaseAborted => return record_chase(ctx, job),
        Build::NothingHeld => return record_nothing_held(ctx, job),
        Build::Built(b) => b,
    };
    match send::send_and_confirm(&ctx.chain.rpc, &built.tx, job.fill.detect_ms, 3).await? {
        SendOutcome::Landed { sig, landed_slot, latency_ms } => {
            return settle_landed(ctx, job, &built, &sig, landed_slot, latency_ms).await;
        }
        SendOutcome::Failed(e) => return record_failed(ctx, job, &e),
        SendOutcome::TimedOut => {}
    }

    // §4.5: not landed in 3 slots → rebuild ONCE with CU × 2, re-check chase;
    // 5 slots total → MISSED, stop — never chase a runner.
    let rebuilt = match route::build_copy_tx(job, &ctx.chain, &ctx.db, &ctx.executor, &ctx.bhcache, 2).await? {
        Build::ChaseAborted => return record_chase(ctx, job),
        Build::NothingHeld => return record_nothing_held(ctx, job),
        Build::Built(b) => b,
    };
    match send::send_and_confirm(&ctx.chain.rpc, &rebuilt.tx, job.fill.detect_ms, 2).await? {
        SendOutcome::Landed { sig, landed_slot, latency_ms } => {
            settle_landed(ctx, job, &rebuilt, &sig, landed_slot, latency_ms).await
        }
        SendOutcome::Failed(e) => record_failed(ctx, job, &e),
        SendOutcome::TimedOut => {
            let mut row = base_row(job, status::MISSED_SLOT);
            row.latency_ms = crate::types::now_ms() - job.fill.detect_ms;
            ctx.db.insert_fill(&row)?;
            Ok(())
        }
    }
}

fn record_chase(ctx: &ExecCtx, job: &CopyJob) -> Result<()> {
    let mut row = base_row(job, status::MISSED_CHASE);
    row.latency_ms = crate::types::now_ms() - job.fill.detect_ms;
    ctx.db.insert_fill(&row)?;
    Ok(())
}

/// Sell with nothing held on-chain (chain-authoritative): vacuous, not
/// skipped — a proportional sell of 0 tokens is 0. The ghost mirror row was
/// already zeroed in route.rs, so fanout stops producing these.
fn record_nothing_held(ctx: &ExecCtx, job: &CopyJob) -> Result<()> {
    ctx.db.record_event(
        "SELL_NOTHING_HELD",
        &serde_json::json!({
            "vault": job.vault_owner.to_string(), "sid": job.sid,
            "mint": job.mint.to_string(),
        }),
    )?;
    Ok(())
}

fn record_failed(ctx: &ExecCtx, job: &CopyJob, err: &str) -> Result<()> {
    let mut row = base_row(job, status::FAILED);
    row.latency_ms = crate::types::now_ms() - job.fill.detect_ms;
    ctx.db.insert_fill(&row)?;
    ctx.db.record_event(
        "COPY_TX_FAILED",
        &serde_json::json!({
            "vault": job.vault_owner.to_string(), "sid": job.sid,
            "mint": job.mint.to_string(), "err": err,
        }),
    )?;
    Ok(())
}

/// Settle from the landed transaction's meta — balance deltas only (§3.3.4
/// discipline applies engine-side too).
async fn settle_landed(
    ctx: &ExecCtx,
    job: &CopyJob,
    _built: &BuiltTx,
    sig: &str,
    landed_slot: u64,
    latency_ms: i64,
) -> Result<()> {
    let signature = solana_sdk::signature::Signature::from_str(sig)?;
    let tx = ctx
        .chain
        .rpc
        .retry("get_transaction_settle", || {
            ctx.chain.rpc.client.get_transaction_with_config(
                &signature,
                solana_client::rpc_config::RpcTransactionConfig {
                    encoding: Some(UiTransactionEncoding::Base64),
                    commitment: Some(solana_commitment_config::CommitmentConfig::confirmed()),
                    max_supported_transaction_version: Some(0),
                },
            )
        })
        .await?;
    let meta = tx
        .transaction
        .meta
        .as_ref()
        .ok_or_else(|| anyhow!("landed tx {sig} has no meta"))?;
    let keys = crate::extract::account_keys(&tx)?;
    let delta_of = |key: &solana_sdk::pubkey::Pubkey| -> i128 {
        keys.iter()
            .position(|k| k == key)
            .map(|i| meta.post_balances[i] as i128 - meta.pre_balances[i] as i128)
            .unwrap_or(0)
    };

    let vault_sol_delta = delta_of(&job.vault_pda);
    let cfg_acc = ctx.chain.config_acc().await?;
    let collector_delta = delta_of(&cfg_acc.fee_collector).max(0) as u64;
    let referral_delta = job
        .referrer
        .as_ref()
        .map(|rf| {
            delta_of(&crate::accounts::referral_pda(&ctx.chain.cfg.program_id, rf)).max(0) as u64
        })
        .unwrap_or(0);

    let vault_owner_s = job.vault_owner.to_string();
    let pda_s = job.vault_pda.to_string();
    let mint_s = job.mint.to_string();
    let pre_tok = crate::extract::token_balances_by_mint(&meta.pre_token_balances, &pda_s);
    let post_tok = crate::extract::token_balances_by_mint(&meta.post_token_balances, &pda_s);
    let token_delta =
        post_tok.get(&mint_s).copied().unwrap_or(0) - pre_tok.get(&mint_s).copied().unwrap_or(0);

    let mirror = ctx
        .db
        .get_position(&vault_owner_s, job.sid, &mint_s)?
        .map(|(qty, wac)| PositionState { qty, wac })
        .unwrap_or(PositionState { qty: 0, wac: 0 });

    let slot_delta = landed_slot as i64 - job.fill.slot as i64;
    match job.side {
        Side::Buy => {
            let qty_out = token_delta.max(0) as u64;
            // Vault paid the swap leg; rent for init_if_needed accounts came
            // from the executor, so the vault delta is the clean spend.
            let sol_spent = (-vault_sol_delta).max(0) as u64;
            if qty_out == 0 {
                return record_failed(ctx, job, "landed buy moved no tokens");
            }
            let our_fill = sol_spent as f64 / qty_out as f64;
            let new_pos = fee::apply_buy(mirror, qty_out, sol_spent)?;
            ctx.db.upsert_position(&vault_owner_s, job.sid, &mint_s, new_pos.qty, new_pos.wac)?;
            ctx.db.adjust_sub_deployed(&vault_owner_s, job.sid, sol_spent as i64)?;

            let mut row = base_row(job, status::LANDED);
            row.our_fill = our_fill;
            row.qty = qty_out;
            row.sol_amount = sol_spent;
            row.latency_ms = latency_ms;
            row.fidelity_bps = fidelity_bps(job.fill.leader_fill_price, our_fill);
            row.sig = Some(sig.to_string());
            row.slot_delta = slot_delta;
            let fill_id = ctx.db.insert_fill(&row)?;

            // Post-buy honeypot probe, async (PRD §4.5) — never user-visible.
            spawn_honeypot_probe(ctx, job, fill_id);
            Ok(())
        }
        Side::Sell => {
            // NOTE (audited, accepted): these row writes are not one SQLite
            // transaction (Db methods each take the mutex). A crash mid-settle
            // leaves a partial mirror for ≤60 s until reconcile re-derives
            // positions/subscriptions from chain truth; fills dedup by leader
            // sig prevents replay. Full atomicity needs a Db::with_txn API —
            // revisit if settle ever writes non-self-healing state.
            let qty_sold = (-token_delta).max(0) as u64;
            if qty_sold == 0 {
                return record_failed(ctx, job, "landed sell moved no tokens");
            }
            // gross = user_credit (vault delta) + fees paid out in the same ix.
            let gross = (vault_sol_delta + collector_delta as i128 + referral_delta as i128)
                .max(0) as u64;
            let our_fill = gross as f64 / qty_sold as f64;

            // Mirror update with the ACTUAL amounts; basis via mirror wac.
            let loss_carry = ctx.db.sub_loss_carry(&vault_owner_s, job.sid)?.unwrap_or(0);
            let sellable = qty_sold.min(mirror.qty);
            let basis = ((sellable as u128 * mirror.wac) / fee::WAC_SCALE) as i64;
            let (new_pos, outcome) = fee::apply_sell(
                PositionState { qty: mirror.qty.max(sellable), wac: mirror.wac },
                sellable,
                gross,
                loss_carry,
                job.referrer.is_some(),
                ctx.chain.cfg.perf_bps,
                ctx.chain.cfg.referral_bps,
            )?;
            ctx.db.set_sub_loss_carry(&vault_owner_s, job.sid, outcome.loss_carry_after)?;
            ctx.db.adjust_sub_deployed(&vault_owner_s, job.sid, -basis)?;

            let mut row = base_row(job, status::LANDED);
            row.our_fill = our_fill;
            row.qty = qty_sold;
            row.sol_amount = gross;
            row.latency_ms = latency_ms;
            row.fidelity_bps = fidelity_bps(job.fill.leader_fill_price, our_fill);
            row.to_collector = collector_delta;
            row.to_referrer = referral_delta;
            row.sig = Some(sig.to_string());
            row.slot_delta = slot_delta;
            ctx.db.insert_fill(&row)?;

            if new_pos.qty == 0 {
                close_round_trip(ctx, job, sig, latency_ms).await?;
                ctx.db.delete_position(&vault_owner_s, job.sid, &mint_s)?;
            } else {
                ctx.db.upsert_position(&vault_owner_s, job.sid, &mint_s, new_pos.qty, new_pos.wac)?;
            }
            Ok(())
        }
    }
}

fn fidelity_bps(leader: f64, ours: f64) -> i64 {
    if leader <= 0.0 {
        return 0;
    }
    (((ours - leader).abs() / leader) * 10_000.0).round() as i64
}

/// Derive the completed round-trip from the fills ledger (no extra tables):
/// cycle = LANDED fills after the previous trade's exit fill.
/// matched_ms = the EXIT fill's measured latency (contract decision).
async fn close_round_trip(ctx: &ExecCtx, job: &CopyJob, exit_sig: &str, exit_latency_ms: i64) -> Result<()> {
    let owner_s = job.vault_owner.to_string();
    let mint_s = job.mint.to_string();
    let boundary = ctx.db.last_cycle_boundary(&owner_s, job.sid, &mint_s)?;
    let cycle = ctx.db.landed_fills_after(&owner_s, job.sid, &mint_s, boundary)?;
    let entry = cycle.iter().find(|f| f.side == "BUY");
    let (entry_ts, sig_entry) = match entry {
        Some(e) => (e.ts, e.sig.clone().unwrap_or_default()),
        None => (now_ts(), String::new()), // repaired/orphan basis — still close
    };
    let cost: i64 = cycle.iter().filter(|f| f.side == "BUY").map(|f| f.sol_amount as i64).sum();
    let credit: i64 = cycle
        .iter()
        .filter(|f| f.side == "SELL")
        .map(|f| f.sol_amount as i64 - f.to_collector as i64 - f.to_referrer as i64)
        .sum();
    let pnl_sol = credit - cost;
    let pnl_pct = if cost > 0 { pnl_sol as f64 / cost as f64 * 100.0 } else { 0.0 };
    let symbol = ctx.chain.registry.symbol_for(&job.mint);
    ctx.db.insert_completed_trade(
        &owner_s,
        job.sid,
        &mint_s,
        &symbol,
        entry_ts,
        now_ts(),
        cost as f64 / 1e9,
        pnl_pct,
        pnl_sol,
        exit_latency_ms, // matched_ms = exit fill latency
        &sig_entry,
        exit_sig,
    )?;
    ctx.db.refresh_metrics_daily(job.sid)?;

    // Best-effort on-chain Position close (qty == 0; rent → vault).
    let ix = crate::ix::close_position_ix(
        &ctx.chain.cfg.program_id,
        &solana_sdk::signer::Signer::pubkey(ctx.executor.as_ref()),
        &job.vault_owner,
        job.sid,
        &job.mint,
    );
    let bh = ctx.bhcache.get(&ctx.chain.rpc).await?;
    if let Ok(msg) = solana_sdk::message::v0::Message::try_compile(
        &solana_sdk::signer::Signer::pubkey(ctx.executor.as_ref()),
        &[ix],
        &[],
        bh,
    ) {
        if let Ok(tx) = solana_sdk::transaction::VersionedTransaction::try_new(
            solana_sdk::message::VersionedMessage::V0(msg),
            &[ctx.executor.as_ref()],
        ) {
            let _ = send::send_and_confirm(&ctx.chain.rpc, &tx, crate::types::now_ms(), 3).await;
        }
    }
    Ok(())
}

/// Post-buy honeypot probe (PRD §4.5): simulate a full exit; on failure mark
/// TRAPPED, alert ops, and retry the exit every 5 s for 10 min. Never
/// user-visible.
fn spawn_honeypot_probe(ctx: &ExecCtx, job: &CopyJob, buy_fill_id: i64) {
    let chain = ctx.chain.clone();
    let db = ctx.db.clone();
    let executor = ctx.executor.clone();
    let bhcache = ctx.bhcache.clone();
    let sells_tx = ctx.sells_tx.clone();
    let job = job.clone();
    tokio::spawn(async move {
        let owner_s = job.vault_owner.to_string();
        let mint_s = job.mint.to_string();
        let Ok(Some((qty, _))) = db.get_position(&owner_s, job.sid, &mint_s) else { return };
        if qty == 0 {
            return;
        }
        let mut exit_job = job.clone();
        exit_job.side = Side::Sell;
        exit_job.amount_in = qty;
        exit_job.priority_exit = true;
        let sim_ok = match route::build_copy_tx(&exit_job, &chain, &db, &executor, &bhcache, 1).await {
            Ok(Build::Built(b)) => chain
                .rpc
                .once("simulate_honeypot", || chain.rpc.client.simulate_transaction(&b.tx))
                .await
                .map(|r| r.value.err.is_none())
                .unwrap_or(true), // RPC hiccup ≠ honeypot
            _ => true,
        };
        if sim_ok {
            return;
        }
        warn!(mint = %mint_s, vault = %owner_s, "honeypot probe FAILED — marking TRAPPED, retrying exit");
        let _ = db.set_fill_status(buy_fill_id, status::TRAPPED);
        let _ = db.record_event(
            "OPS_ALERT",
            &serde_json::json!({
                "kind": "TRAPPED", "vault": owner_s, "sid": job.sid, "mint": mint_s,
            }),
        );
        // Retry exit via the (preempting) sell queue: 15 s cadence × 10 min.
        // 15 s > the settle window, so at most one attempt is in flight —
        // 5 s flooded the queue with duplicates of the same position.
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_secs(15)).await;
            match db.get_position(&owner_s, job.sid, &mint_s) {
                Ok(Some((q, _))) if q > 0 => {
                    let mut retry = exit_job.clone();
                    retry.amount_in = q;
                    if sells_tx.send(retry).await.is_err() {
                        return;
                    }
                }
                _ => return, // exited (or position gone) — done
            }
        }
    });
}

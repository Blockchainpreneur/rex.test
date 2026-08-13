//! Rex.fun engine daemon (PRD §4): detect → extract → fan-out → route → send,
//! plus the 60 s reconciler (§5), the 5 s exit watcher (A4), and the
//! rex_converter (§2.4/§4.7). Devnet build; `--features mainnet` compiles the
//! documented M6 stubs (Yellowstone / Jupiter / staked sender).
//!
//! No port — sole writer of `data/rex.db` (WAL); the API reads it.

mod accounts;
mod blocklist;
mod chain;
mod config;
mod converter;
mod db;
mod detect;
mod exec;
mod extract;
mod fanout;
mod fee;
mod ix;
mod reconcile;
mod route;
mod rpc;
mod send;
mod signal;
mod types;

use anyhow::{Context, Result};
use solana_sdk::signature::{Keypair, Signature};
use solana_transaction_status::UiTransactionEncoding;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

use crate::types::{CopyJob, Side};

fn load_keypair(path: &std::path::Path) -> Result<Keypair> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("reading executor keyfile {}", path.display()))?;
    let bytes: Vec<u8> = serde_json::from_str(&raw)
        .with_context(|| format!("parsing executor keyfile {}", path.display()))?;
    Keypair::try_from(bytes.as_slice()).context("invalid executor keypair bytes")
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "engine=info".into()),
        )
        .init();

    let cfg = config::EngineConfig::load()?;
    info!(network = %cfg.network, program = %cfg.program_id, "engine starting");
    let registry = config::Registry::load(&cfg)?;
    let db = Arc::new(db::Db::open(&cfg.db_path)?);
    let rpc = Arc::new(rpc::Rpc::new(&cfg.rpc_http_url));
    let chain = Arc::new(chain::Chain::new(rpc.clone(), cfg.clone(), registry.clone()));
    let executor = Arc::new(load_keypair(&cfg.executor_key_path)?);
    let bhcache = Arc::new(send::BlockhashCache::new());
    let blocklist = Arc::new(blocklist::Blocklist::new());

    // Channels: detected leader txs; sell jobs; buy jobs. Sells and buys are
    // separate so the executor's biased select gives sells absolute priority.
    let (det_tx, mut det_rx) = mpsc::channel::<detect::Detected>(256);
    let (sells_tx, sells_rx) = mpsc::channel::<CopyJob>(1024);
    let (buys_tx, buys_rx) = mpsc::channel::<CopyJob>(1024);

    // Detect: one logsSubscribe watcher per leader (PRD §4.1 devnet path).
    let dedup = Arc::new(detect::Dedup::new(db.clone())?);
    let leaders: Vec<_> = registry
        .leader_to_sid
        .iter()
        .map(|(leader, sid)| (*leader, *sid))
        .collect();
    if leaders.is_empty() {
        warn!("strategies.json has no leaders — engine will only reconcile/convert");
    }
    detect::spawn_leader_watchers(cfg.rpc_ws_url.clone(), leaders.clone(), dedup.clone(), det_tx.clone());
    // HTTP polling fallback — devnet WS mentions filters go silently deaf
    // (2026-08-05); shared dedup makes both sources safe together.
    detect::spawn_leader_pollers(rpc.clone(), leaders, dedup, det_tx);

    // Executor.
    let exec_ctx = Arc::new(exec::ExecCtx {
        chain: chain.clone(),
        db: db.clone(),
        executor: executor.clone(),
        bhcache: bhcache.clone(),
        blocklist,
        sells_tx: sells_tx.clone(),
    });
    tokio::spawn(exec::run_executor(exec_ctx, sells_rx, buys_rx));

    // Reconciler (60 s) + exit watcher (5 s).
    let reconciler = Arc::new(reconcile::Reconciler::new(
        chain.clone(),
        db.clone(),
        sells_tx.clone(),
    ));
    tokio::spawn(reconciler.run());

    // rex_converter (30 s ⇒ ≤60 s SLO).
    tokio::spawn(converter::run_converter(
        chain.clone(),
        db.clone(),
        executor.clone(),
        bhcache.clone(),
    ));

    // Fee-payer watchdog: a broke executor is INVISIBLE otherwise — the RPC
    // accepts every broadcast and leaders drop the tx silently (no send error,
    // no landing), which reads as "engine hung". Warn loudly + persist event.
    {
        let wd_rpc = rpc.clone();
        let wd_db = db.clone();
        let wd_pk = solana_sdk::signer::Signer::pubkey(executor.as_ref());
        const MIN_EXECUTOR_LAMPORTS: u64 = 50_000_000; // 0.05 SOL
        tokio::spawn(async move {
            loop {
                if let Ok(bal) = wd_rpc.retry("executor_balance", || wd_rpc.client.get_balance(&wd_pk)).await {
                    if bal < MIN_EXECUTOR_LAMPORTS {
                        warn!(
                            balance_sol = bal as f64 / 1e9,
                            "EXECUTOR LOW ON SOL — all sends (copies, conversions) will be dropped silently; fund it"
                        );
                        let _ = wd_db.record_event(
                            "EXECUTOR_LOW_SOL",
                            &serde_json::json!({ "lamports": bal }),
                        );
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            }
        });
    }

    // Pipeline: Detected → fetch tx → extract §4.2 → fan-out §4.3 → queues.
    let pipe_chain = chain.clone();
    let pipe_db = db.clone();
    let pipe = tokio::spawn(async move {
        while let Some(det) = det_rx.recv().await {
            let sig = match Signature::from_str(&det.signature) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let tx = pipe_chain
                .rpc
                .retry("get_transaction_detect", || {
                    pipe_chain.rpc.client.get_transaction_with_config(
                        &sig,
                        solana_client::rpc_config::RpcTransactionConfig {
                            encoding: Some(UiTransactionEncoding::Base64),
                            commitment: Some(
                                solana_commitment_config::CommitmentConfig::confirmed(),
                            ),
                            max_supported_transaction_version: Some(0),
                        },
                    )
                })
                .await;
            let tx = match tx {
                Ok(t) => t,
                Err(e) => {
                    warn!(sig = %det.signature, err = %e, "leader tx fetch failed");
                    continue;
                }
            };
            let fill = match extract::classify(&det, &tx) {
                Ok(Some(f)) => Arc::new(f),
                Ok(None) => continue, // trap / dust / not-a-swap
                Err(e) => {
                    warn!(sig = %det.signature, err = %e, "extract failed");
                    continue;
                }
            };
            info!(
                sid = fill.sid, side = fill.side.as_str(), mint = %fill.mint,
                sol = fill.leader_notional_lamports(), sig = %fill.sig,
                "leader fill classified"
            );
            match fanout::fan_out(fill.clone(), &pipe_chain, &pipe_db).await {
                Ok(jobs) => {
                    for job in jobs {
                        let ch = match job.side {
                            Side::Sell => &sells_tx,
                            Side::Buy => &buys_tx,
                        };
                        if ch.send(job).await.is_err() {
                            return; // shutting down
                        }
                    }
                }
                Err(e) => {
                    error!(sig = %fill.sig, err = %e, "fan-out failed");
                    let _ = pipe_db.record_event(
                        "FANOUT_ERROR",
                        &serde_json::json!({ "leader_sig": fill.sig, "err": e.to_string() }),
                    );
                }
            }
        }
    });

    tokio::select! {
        _ = tokio::signal::ctrl_c() => info!("ctrl-c — engine shutting down"),
        _ = pipe => warn!("pipeline task ended"),
    }
    Ok(())
}

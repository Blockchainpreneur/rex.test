//! Detect (PRD §4.1, devnet path): one RPC-websocket `logsSubscribe`
//! (mentions=[leader]) task per leader, auto-reconnecting. Dedup =
//! in-process HashSet + SQLite events table (no redis on devnet).
//!
//! Mainnet (feature = "mainnet"): Yellowstone gRPC stub — compiles but
//! returns a documented error until M6 (PRD §11).

use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use solana_client::nonblocking::pubsub_client::PubsubClient;
use solana_client::rpc_config::{RpcTransactionLogsConfig, RpcTransactionLogsFilter};
use solana_commitment_config::CommitmentConfig;
use solana_sdk::pubkey::Pubkey;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Mutex};
use tracing::{info, warn};

use crate::db::Db;
use crate::rpc::Rpc;
use crate::types::{now_ms, now_ts};

/// A raw detected leader transaction, pre-extraction.
#[derive(Debug, Clone)]
pub struct Detected {
    pub leader: Pubkey,
    pub sid: u16,
    pub signature: String,
    pub slot: u64,
    /// Engine wall-clock ms at notification — latency measurement origin.
    pub detect_ms: i64,
}

pub struct Dedup {
    seen: Mutex<HashSet<String>>,
    db: Arc<Db>,
}

impl Dedup {
    pub fn new(db: Arc<Db>) -> Result<Self> {
        // Seed from SQLite so a restart never double-copies (300 s window,
        // mirroring the mainnet Redis `EX 300`).
        let recent = db.recent_copied_sigs(now_ts() - 300)?;
        Ok(Self { seen: Mutex::new(recent.into_iter().collect()), db })
    }

    /// True if `sig` is new (and now marked in both layers).
    pub async fn claim(&self, sig: &str) -> Result<bool> {
        {
            let mut seen = self.seen.lock().await;
            if !seen.insert(sig.to_string()) {
                return Ok(false);
            }
        }
        self.db.mark_copied_sig(sig)
    }
}

/// Spawn one logsSubscribe loop per leader; emits Detected into `tx`.
/// Each task reconnects forever with backoff (slot-replay on devnet is
/// approximated by the reconciler's periodic sweep — §4.1 devnet note).
pub fn spawn_leader_watchers(
    ws_url: String,
    leaders: Vec<(Pubkey, u16)>,
    dedup: Arc<Dedup>,
    tx: mpsc::Sender<Detected>,
) {
    for (leader, sid) in leaders {
        let ws_url = ws_url.clone();
        let dedup = dedup.clone();
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut backoff_ms = 500u64;
            loop {
                match watch_one(&ws_url, leader, sid, &dedup, &tx).await {
                    Ok(()) => {
                        // Stream ended cleanly (server closed) — reconnect fast.
                        backoff_ms = 500;
                    }
                    Err(e) => {
                        warn!(leader = %leader, sid, err = %e, backoff_ms, "leader watcher error; reconnecting");
                        backoff_ms = (backoff_ms * 2).min(15_000);
                    }
                }
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            }
        });
    }
}

/// HTTP polling fallback (2026-08-05): devnet's logsSubscribe mentions filter
/// goes silently deaf for long stretches — subscriptions succeed, nothing is
/// ever pushed, and the stale-stream guard alone just resubscribes into the
/// same dead endpoint. Poll getSignaturesForAddress per leader as a second
/// detection source; the shared Dedup makes WS + polling safe together. The
/// cursor starts at the CURRENT newest signature so a (re)start never replays
/// stale leader fills.
const POLL_SECS: u64 = 5;

pub fn spawn_leader_pollers(
    rpc: Arc<Rpc>,
    leaders: Vec<(Pubkey, u16)>,
    dedup: Arc<Dedup>,
    tx: mpsc::Sender<Detected>,
) {
    use solana_client::rpc_client::GetConfirmedSignaturesForAddress2Config;
    use solana_sdk::signature::Signature;
    use std::str::FromStr;

    for (leader, sid) in leaders {
        let rpc = rpc.clone();
        let dedup = dedup.clone();
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut cursor: Option<Signature> = None;
            loop {
                let until = cursor;
                let res = rpc
                    .once("poll_leader_sigs", || {
                        rpc.client.get_signatures_for_address_with_config(
                            &leader,
                            GetConfirmedSignaturesForAddress2Config {
                                before: None,
                                until,
                                limit: Some(16),
                                commitment: Some(CommitmentConfig::confirmed()),
                            },
                        )
                    })
                    .await;
                match res {
                    Ok(sigs) => {
                        if let Some(newest) = sigs.first() {
                            if let Ok(s) = Signature::from_str(&newest.signature) {
                                let first_pass = cursor.is_none();
                                cursor = Some(s);
                                if !first_pass {
                                    // oldest → newest so copies keep leader order
                                    for e in sigs.iter().rev() {
                                        if e.err.is_some() {
                                            continue;
                                        }
                                        if !dedup.claim(&e.signature).await.unwrap_or(false) {
                                            continue;
                                        }
                                        let d = Detected {
                                            leader,
                                            sid,
                                            signature: e.signature.clone(),
                                            slot: e.slot,
                                            detect_ms: now_ms(),
                                        };
                                        if tx.send(d).await.is_err() {
                                            return; // engine shutting down
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(e) => {
                        // -32020 "Transaction not found": the load-balanced
                        // devnet RPC can land on a node that hasn't indexed
                        // our `until` cursor yet — reset it (re-init pass,
                        // no replay) instead of erroring forever on lagging
                        // nodes; the shared dedup absorbs any overlap.
                        if e.to_string().contains("-32020") {
                            cursor = None;
                        }
                        warn!(leader = %leader, sid, err = %e, "leader sig poll failed");
                    }
                }
                tokio::time::sleep(Duration::from_secs(POLL_SECS)).await;
            }
        });
    }
}

async fn watch_one(
    ws_url: &str,
    leader: Pubkey,
    sid: u16,
    dedup: &Dedup,
    tx: &mpsc::Sender<Detected>,
) -> Result<()> {
    let client = PubsubClient::new(ws_url)
        .await
        .map_err(|e| anyhow!("pubsub connect {ws_url}: {e}"))?;
    let (mut stream, _unsub) = client
        .logs_subscribe(
            RpcTransactionLogsFilter::Mentions(vec![leader.to_string()]),
            RpcTransactionLogsConfig { commitment: Some(CommitmentConfig::confirmed()) },
        )
        .await
        .map_err(|e| anyhow!("logs_subscribe({leader}): {e}"))?;
    info!(leader = %leader, sid, "leader watcher subscribed");

    // Stale-stream watchdog: a half-dead devnet WS keeps the subscription
    // open but never pushes — `next()` would then block FOREVER and the
    // leader goes dark silently (observed 2026-08-05 post-restart). Bound the
    // wait and resubscribe; for genuinely idle leaders this is a harmless
    // periodic reconnect.
    const STALE_STREAM_SECS: u64 = 600;
    loop {
        let resp = match tokio::time::timeout(
            Duration::from_secs(STALE_STREAM_SECS),
            stream.next(),
        )
        .await
        {
            Err(_) => {
                return Err(anyhow!(
                    "no items for {STALE_STREAM_SECS}s — resubscribing (stale stream guard)"
                ));
            }
            Ok(None) => break,
            Ok(Some(r)) => r,
        };
        let detect_ms = now_ms();
        let sig = resp.value.signature.clone();
        if resp.value.err.is_some() {
            continue; // failed leader tx — nothing to mirror
        }
        if !dedup.claim(&sig).await? {
            continue;
        }
        let d = Detected { leader, sid, signature: sig, slot: resp.context.slot, detect_ms };
        if tx.send(d).await.is_err() {
            return Ok(()); // engine shutting down
        }
    }
    Ok(())
}

// ---- mainnet stub (PRD §11 / Cargo `mainnet` feature) ----------------------

#[cfg(feature = "mainnet")]
pub async fn spawn_yellowstone_watchers(
    _grpc_url: &str,
    _token: &str,
    _leaders: Vec<(Pubkey, u16)>,
    _dedup: Arc<Dedup>,
    _tx: mpsc::Sender<Detected>,
) -> Result<()> {
    Err(anyhow!(
        "Yellowstone gRPC detect is an M6 mainnet deliverable (PRD §11); \
         the devnet build uses logsSubscribe"
    ))
}

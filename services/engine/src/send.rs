//! Landing (PRD §4.5/§4.6, devnet): plain RPC send with
//! `skip_preflight = true, max_retries = 0`, self-rebroadcast every 200 ms for
//! the slot budget, status-polled. Sign once — identical bytes on every
//! rebroadcast; signature dedup on-chain ⇒ no double-fill.
//!
//! The caller (exec.rs) owns the §4.5 escalation: 3 slots → rebuild once
//! (CU × 2, chase re-check) → 5 slots total → MISSED, never chase a runner.
//!
//! Mainnet (feature = "mainnet"): staked sender + Jito stub until M6.

use anyhow::{anyhow, Result};
use solana_client::rpc_client::SerializableTransaction;
use solana_client::rpc_config::RpcSendTransactionConfig;
use solana_sdk::hash::Hash;
use solana_sdk::transaction::VersionedTransaction;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tracing::{debug, warn};

use crate::config::{REBROADCAST_INTERVAL_MS, SLOT_MS};
use crate::rpc::Rpc;
use crate::types::now_ms;

/// 400 ms blockhash cache (PRD §4.4).
pub struct BlockhashCache {
    inner: Mutex<Option<(Hash, Instant)>>,
}

impl BlockhashCache {
    pub fn new() -> Self {
        Self { inner: Mutex::new(None) }
    }

    pub async fn get(&self, rpc: &Rpc) -> Result<Hash> {
        {
            let guard = self.inner.lock().expect("blockhash mutex");
            if let Some((h, at)) = *guard {
                if at.elapsed() < Duration::from_millis(crate::config::BLOCKHASH_CACHE_MS) {
                    return Ok(h);
                }
            }
        }
        let h = rpc
            .retry("get_latest_blockhash", || rpc.client.get_latest_blockhash())
            .await?;
        *self.inner.lock().expect("blockhash mutex") = Some((h, Instant::now()));
        Ok(h)
    }
}

#[derive(Debug)]
pub enum SendOutcome {
    Landed {
        sig: String,
        landed_slot: u64,
        /// ms from detect to confirmed landing.
        latency_ms: i64,
    },
    /// Slot budget exhausted without landing.
    TimedOut,
    /// Transaction landed but failed, or send was rejected non-transiently.
    Failed(String),
}

/// Send + rebroadcast + poll for up to `slot_budget` slots (devnet slot-time
/// approximation SLOT_MS; §4.8 marks devnet latency informational).
pub async fn send_and_confirm(
    rpc: &Rpc,
    tx: &VersionedTransaction,
    detect_ms: i64,
    slot_budget: u64,
) -> Result<SendOutcome> {
    let sig = *tx.get_signature();
    let cfg = RpcSendTransactionConfig {
        skip_preflight: true,
        max_retries: Some(0),
        ..Default::default()
    };
    let deadline = Instant::now() + Duration::from_millis(slot_budget * SLOT_MS);
    let mut last_send_err: Option<String> = None;

    // Initial broadcast.
    if let Err(e) = rpc
        .once("send_transaction", || rpc.client.send_transaction_with_config(tx, cfg.clone()))
        .await
    {
        last_send_err = Some(e.to_string());
    }

    let sigs = [sig];
    loop {
        // Poll status.
        let statuses = rpc
            .once("get_signature_statuses", || rpc.client.get_signature_statuses(&sigs))
            .await;
        if let Ok(resp) = statuses {
            if let Some(Some(st)) = resp.value.first() {
                if let Some(err) = &st.err {
                    return Ok(SendOutcome::Failed(format!("tx error: {err:?}")));
                }
                if st.satisfies_commitment(
                    solana_commitment_config::CommitmentConfig::confirmed(),
                ) {
                    return Ok(SendOutcome::Landed {
                        sig: sig.to_string(),
                        landed_slot: st.slot,
                        latency_ms: now_ms() - detect_ms,
                    });
                }
            }
        }
        if Instant::now() >= deadline {
            // warn, not debug: a silent TimedOut loop (e.g. RPC throttling every
            // broadcast) is invisible at info level and looks like a hang.
            warn!(%sig, ?last_send_err, "send window exhausted");
            return Ok(SendOutcome::TimedOut);
        }
        // Rebroadcast identical bytes.
        tokio::time::sleep(Duration::from_millis(REBROADCAST_INTERVAL_MS)).await;
        if let Err(e) = rpc
            .once("send_transaction_rb", || {
                rpc.client.send_transaction_with_config(tx, cfg.clone())
            })
            .await
        {
            last_send_err = Some(e.to_string());
        }
    }
}

// ---- mainnet stub (PRD §11) ------------------------------------------------

#[cfg(feature = "mainnet")]
pub async fn send_via_staked_sender(_tx: &VersionedTransaction) -> Result<SendOutcome> {
    Err(anyhow!(
        "staked sender + Jito fallback is an M6 mainnet deliverable (PRD §11); \
         the devnet build uses plain RPC send with self-rebroadcast"
    ))
}

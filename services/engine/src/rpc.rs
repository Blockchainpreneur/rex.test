//! Rate-limited, retrying RPC access.
//!
//! Public devnet RPC is flaky and limited (~5 rps global). Every call goes
//! through a global rate gate (5 permits, each held ~1 s → ≤5 rps) and an
//! exponential-backoff retry loop with jitter.

use anyhow::{anyhow, Context, Result};
use solana_client::nonblocking::rpc_client::RpcClient;
use solana_sdk::commitment_config::CommitmentConfig;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tracing::warn;

const MAX_ATTEMPTS: u32 = 5;
const BASE_BACKOFF_MS: u64 = 250;
const RATE_WINDOW_MS: u64 = 1_000;
const MAX_INFLIGHT_PER_SEC: usize = 5;

pub struct Rpc {
    pub client: RpcClient,
    gate: Arc<Semaphore>,
}

/// Cheap deterministic-ish jitter without a rand dependency.
fn jitter_ms(max: u64) -> u64 {
    if max == 0 {
        return 0;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    nanos % max
}

impl Rpc {
    pub fn new(http_url: &str) -> Self {
        Self {
            client: RpcClient::new_with_commitment(http_url.to_string(), CommitmentConfig::confirmed()),
            gate: Arc::new(Semaphore::new(MAX_INFLIGHT_PER_SEC)),
        }
    }

    /// Acquire a rate slot; the permit is returned to the pool ~1 s later,
    /// bounding sustained throughput to ≤5 calls/s process-wide.
    async fn rate_slot(&self) {
        // Semaphore is never closed; acquire only fails on close.
        let permit = self.gate.clone().acquire_owned().await.expect("rpc gate closed");
        permit.forget();
        let gate = self.gate.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(RATE_WINDOW_MS)).await;
            gate.add_permits(1);
        });
    }

    /// Run `op` with the rate gate + retry/backoff. `op` is re-invoked on
    /// each attempt; it must be cheap to rebuild.
    pub async fn retry<T, Fut, F>(&self, name: &str, mut op: F) -> Result<T>
    where
        Fut: Future<Output = solana_client::client_error::Result<T>>,
        F: FnMut() -> Fut,
    {
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..MAX_ATTEMPTS {
            self.rate_slot().await;
            match op().await {
                Ok(v) => return Ok(v),
                Err(e) => {
                    let backoff = BASE_BACKOFF_MS * (1u64 << attempt) + jitter_ms(120);
                    warn!(rpc_op = name, attempt, err = %e, backoff_ms = backoff, "rpc call failed; backing off");
                    last_err = Some(anyhow!(e.to_string()));
                    tokio::time::sleep(Duration::from_millis(backoff)).await;
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("rpc {name}: no attempts ran")))
            .with_context(|| format!("rpc {name} failed after {MAX_ATTEMPTS} attempts"))
    }

    /// Single attempt through the rate gate, no retry (used by the
    /// rebroadcast loop where the caller owns the retry policy).
    pub async fn once<T, Fut, F>(&self, name: &str, mut op: F) -> Result<T>
    where
        Fut: Future<Output = solana_client::client_error::Result<T>>,
        F: FnMut() -> Fut,
    {
        self.rate_slot().await;
        op().await.map_err(|e| anyhow!("rpc {name}: {e}"))
    }
}

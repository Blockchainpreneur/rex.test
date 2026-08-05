//! rex_converter (PRD §2.4b, funding split v2 — user directive 2026-08-03):
//! a fixed fraction (REX_SPLIT_BPS, default 50%) of cumulative net deposits
//! auto-converts **free** SOL → REX via `convert_excess_to_rex` (no fee; I6
//! post-check on-chain). The other half funds the Hyperliquid strategy pool
//! (credited API-side from the same cum_net_usd ledger). Ops-only: logs
//! `REX_CONVERT{usd, lamports, sig}` to events + a `rex_conversions` row
//! (vault column = OWNER base58). Rendered nowhere.
//!
//! Cadence: 30 s loop ⇒ "≤ 60 s of deposit" SLO; a shortfall (free < needed)
//! simply retries on later passes — that subsumes the hourly retry and the
//! free-balance-event retry (§2.4).

use anyhow::Result;
use solana_sdk::message::{v0, VersionedMessage};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Keypair;
use solana_sdk::signer::Signer;
use solana_sdk::transaction::VersionedTransaction;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

use crate::chain::Chain;
use crate::config::{BUY_SLIPPAGE_BPS, LAMPORTS_PER_SOL};
use crate::db::Db;
use crate::ix::convert_excess_to_rex_ix;
use crate::route::cp_quote;
use crate::send::{self, BlockhashCache, SendOutcome};
use crate::types::now_ms;

const LOOP_SECS: u64 = 30;
/// Below $1 nothing converts (PRD §2.4); also skip dust lamport legs.
const MIN_CONVERT_USD: f64 = 1.0;
const MIN_CONVERT_LAMPORTS: u64 = 1_000_000; // 0.001 SOL
/// A timed-out conversion may still land while its blockhash stays valid
/// (~60-90 s). Until this TTL passes we neither rebuild (over-conversion)
/// nor forget it (under-count if it landed).
const PENDING_TTL_MS: i64 = 120_000;

pub async fn run_converter(
    chain: Arc<Chain>,
    db: Arc<Db>,
    executor: Arc<Keypair>,
    bhcache: Arc<BlockhashCache>,
) {
    loop {
        if let Err(e) = pass(&chain, &db, &executor, &bhcache).await {
            warn!(err = %e, "rex_converter pass failed");
        }
        tokio::time::sleep(Duration::from_secs(LOOP_SECS)).await;
    }
}

async fn pass(
    chain: &Chain,
    db: &Db,
    executor: &Keypair,
    bhcache: &BlockhashCache,
) -> Result<()> {
    let owners = db.all_vault_owners()?;
    for owner_s in owners {
        let Ok(owner) = Pubkey::from_str(&owner_s) else { continue };
        let Some(money) = db.vault_money(&owner_s)? else { continue };
        // §2.4b: to_convert_usd = cum_net_usd × rex_split − converted_usd
        let to_convert_usd =
            money.cum_net_usd * chain.cfg.rex_split - money.converted_usd;
        if to_convert_usd <= MIN_CONVERT_USD {
            continue;
        }
        if let Err(e) = convert_one(chain, db, executor, bhcache, &owner, &owner_s, to_convert_usd).await
        {
            warn!(vault = %owner_s, err = %e, "REX conversion attempt failed; will retry");
        }
    }
    Ok(())
}

async fn convert_one(
    chain: &Chain,
    db: &Db,
    executor: &Keypair,
    bhcache: &BlockhashCache,
    owner: &Pubkey,
    owner_s: &str,
    to_convert_usd: f64,
) -> Result<()> {
    // Resolve any conversion that timed out on a previous pass BEFORE building
    // a new one — the old tx can land late and double-convert otherwise.
    let kv_pending = format!("pending_convert:{owner_s}");
    if let Some(raw) = db.kv_get(&kv_pending)? {
        if !raw.is_empty() {
            let p: serde_json::Value = serde_json::from_str(&raw).unwrap_or_default();
            let sig_s = p["sig"].as_str().unwrap_or("").to_string();
            let usd = p["usd"].as_f64().unwrap_or(0.0);
            let lam = p["lamports"].as_u64().unwrap_or(0);
            let at = p["at_ms"].as_i64().unwrap_or(0);
            if let Ok(sig) = solana_sdk::signature::Signature::from_str(&sig_s) {
                let sigs = [sig];
                let landed = chain
                    .rpc
                    .once("get_signature_statuses_convert", || {
                        chain.rpc.client.get_signature_statuses(&sigs)
                    })
                    .await
                    .ok()
                    .and_then(|r| r.value.into_iter().next().flatten())
                    .map(|st| st.err.is_none())
                    .unwrap_or(false);
                if landed {
                    db.add_converted_usd(owner_s, usd)?;
                    db.insert_rex_conversion(owner_s, usd, lam, &sig_s)?;
                    db.record_event(
                        "REX_CONVERT",
                        &serde_json::json!({ "vault": owner_s, "usd": usd, "lamports": lam, "sig": sig_s, "late": true }),
                    )?;
                    db.kv_set(&kv_pending, "")?;
                } else if now_ms() - at < PENDING_TTL_MS {
                    return Ok(()); // may still land — do not rebuild yet
                } else {
                    db.kv_set(&kv_pending, "")?; // blockhash expired; safe to retry
                }
            } else {
                db.kv_set(&kv_pending, "")?;
            }
        }
    }

    // Free balance only (I6): lamports − (alloc_total − deployed_total) − min_reserve.
    let Some(vault) = chain.vault(owner).await? else { return Ok(()) };
    let lamports = chain.vault_lamports(owner).await?;
    let earmark = vault.alloc_total.saturating_sub(vault.deployed_total);
    let free = lamports.saturating_sub(earmark).saturating_sub(vault.min_reserve);

    let want =
        ((to_convert_usd / chain.cfg.sol_price_usd) * LAMPORTS_PER_SOL as f64) as u64;
    let amount = want.min(free);
    if amount < MIN_CONVERT_LAMPORTS {
        return Ok(()); // shortfall — retried next pass / next free-balance change
    }

    // Quote REX out on the devnet REXdev pool; conservative min_out.
    let pool = chain.pool(&chain.cfg.rex_mint).await?;
    let out = cp_quote(pool.sol_reserve, pool.token_reserve, amount);
    if out == 0 {
        return Ok(());
    }
    let min_out = out - (out as u128 * BUY_SLIPPAGE_BPS as u128 / 10_000) as u64;

    let ix = convert_excess_to_rex_ix(
        &chain.cfg.program_id,
        &chain.cfg.test_amm_id,
        &executor.pubkey(),
        owner,
        &chain.cfg.rex_mint,
        amount,
        min_out,
    );
    let bh = bhcache.get(&chain.rpc).await?;
    let msg = v0::Message::try_compile(&executor.pubkey(), &[ix], &[], bh)?;
    let tx = VersionedTransaction::try_new(VersionedMessage::V0(msg), &[executor])?;

    // 75 slots (~30 s): conversions are background ops — a 2 s window under
    // devnet congestion times out every attempt and the pending loop spins
    // forever without a single landing.
    match send::send_and_confirm(&chain.rpc, &tx, now_ms(), 75).await? {
        SendOutcome::Landed { sig, .. } => {
            let usd = amount as f64 / LAMPORTS_PER_SOL as f64 * chain.cfg.sol_price_usd;
            db.add_converted_usd(owner_s, usd)?;
            db.insert_rex_conversion(owner_s, usd, amount, &sig)?;
            db.record_event(
                "REX_CONVERT",
                &serde_json::json!({ "vault": owner_s, "usd": usd, "lamports": amount, "sig": sig }),
            )?;
            info!(vault = %owner_s, usd, lamports = amount, %sig, "REX conversion landed");
            Ok(())
        }
        SendOutcome::TimedOut => {
            // Park the signature: the next pass resolves landed/expired first.
            let usd = amount as f64 / LAMPORTS_PER_SOL as f64 * chain.cfg.sol_price_usd;
            let sig = tx.signatures.first().map(|s| s.to_string()).unwrap_or_default();
            db.kv_set(
                &kv_pending,
                &serde_json::json!({ "sig": sig, "usd": usd, "lamports": amount, "at_ms": now_ms() })
                    .to_string(),
            )?;
            Ok(())
        }
        SendOutcome::Failed(e) => {
            db.record_event(
                "REX_CONVERT_FAILED",
                &serde_json::json!({ "vault": owner_s, "err": e }),
            )?;
            Ok(())
        }
    }
}

//! Fan-out (PRD §4.3): one leader fill → n independent per-vault CopyJobs.
//!
//!  a) Impact scale, buys only: Σbuy_i vs pool SOL reserve, cap 200 bps,
//!     pro-rata scale + re-floor dust. Sells never scaled.
//!  b) Fairness: submission order = sort sha256(leader_sig ‖ vault_pubkey).
//!  c) Chase guard runs at build time (route.rs) — quote freshness matters.
//!  d) Sell preemption is absolute: callers dispatch every sell before any
//!     queued buy (two channels, biased select in exec.rs).
//!
//! Engine-side gating uses the DB mirror (≤60 s stale, plus inline updates on
//! every landed fill); the program's `require!`s in §3.3 are the authority —
//! a stale-mirror buy simply fails on-chain and is recorded FAILED.

use anyhow::Result;
use sha2::{Digest, Sha256};
use solana_sdk::pubkey::Pubkey;
use std::str::FromStr;
use std::sync::Arc;
use tracing::warn;

use crate::chain::Chain;
use crate::config::{DUST_FLOOR_LAMPORTS, FULL_EXIT_BPS, IMPACT_CAP_BPS};
use crate::db::{Db, FillRow};
use crate::types::{now_ms, now_ts, status, CopyJob, LeaderFill, Side};

fn fairness_key(leader_sig: &str, vault_owner: &Pubkey) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(leader_sig.as_bytes());
    h.update(vault_owner.as_ref());
    h.finalize().into()
}

fn skip_dust_row(fill: &LeaderFill, owner: &str, notional: u64) -> FillRow {
    FillRow {
        leader_sig: fill.sig.clone(),
        vault: owner.to_string(), // OWNER base58 (contract decision)
        sid: fill.sid,
        mint: fill.mint.to_string(),
        side: fill.side.as_str().to_string(),
        leader_fill: fill.leader_fill_price,
        our_fill: 0.0,
        qty: 0,
        sol_amount: notional,
        latency_ms: now_ms() - fill.detect_ms,
        fidelity_bps: 0,
        to_collector: 0,
        to_referrer: 0,
        sig: None,
        slot_delta: 0,
        status: status::SKIP_DUST.to_string(),
        ts: now_ts(),
    }
}

/// Produce the ordered job list for one leader fill. Sells and buys are
/// returned separately so the caller can enforce sell preemption.
pub async fn fan_out(
    fill: Arc<LeaderFill>,
    chain: &Chain,
    db: &Db,
) -> Result<Vec<CopyJob>> {
    match fill.side {
        Side::Buy => fan_out_buys(fill, chain, db).await,
        Side::Sell => fan_out_sells(fill, chain, db).await,
    }
}

async fn fan_out_buys(fill: Arc<LeaderFill>, chain: &Chain, db: &Db) -> Result<Vec<CopyJob>> {
    // Global + strategy gates (buys only — A5).
    let cfg_acc = chain.config_acc().await?;
    if cfg_acc.paused {
        return Ok(Vec::new());
    }
    match chain.strategy(fill.sid).await {
        Ok(s) if !s.active => return Ok(Vec::new()),
        Ok(_) => {}
        Err(e) => {
            warn!(sid = fill.sid, err = %e, "strategy fetch failed; skipping buy fan-out");
            return Ok(Vec::new());
        }
    }

    let leader_equity = chain.leader_equity(&fill.leader).await?;
    if leader_equity == 0 {
        return Ok(Vec::new());
    }
    let leader_notional = fill.leader_notional_lamports();

    // Candidate sizing per subscriber (PRD §2.3):
    //   ratio_i = allocation_i / leader_equity; buy_i = leader_notional × ratio_i,
    //   clamped to allocation headroom; < 0.02 SOL → SKIP_DUST.
    struct Cand {
        owner: Pubkey,
        owner_s: String,
        notional: u64,
    }
    let mut cands: Vec<Cand> = Vec::new();
    for owner_s in db.active_subscribers(fill.sid)? {
        let owner = match Pubkey::from_str(&owner_s) {
            Ok(o) => o,
            Err(_) => continue,
        };
        // allocation/deployed from the mirror; program enforces the truth.
        let (allocation, deployed) = {
            let conn_row = db_sub_row(db, &owner_s, fill.sid)?;
            match conn_row {
                Some(v) => v,
                None => continue,
            }
        };
        let ratio = allocation as f64 / leader_equity as f64;
        let raw = (leader_notional as f64 * ratio) as u64;
        let headroom = allocation.saturating_sub(deployed);
        let notional = raw.min(headroom);
        if notional < *DUST_FLOOR_LAMPORTS {
            db.insert_fill(&skip_dust_row(&fill, &owner_s, notional))?;
            continue;
        }
        cands.push(Cand { owner, owner_s, notional });
    }
    if cands.is_empty() {
        return Ok(Vec::new());
    }

    // Impact scale (buys only): impact_bps ≈ Σbuy_i / pool_sol_reserve × 10⁴.
    let pool = chain.pool(&fill.mint).await?;
    let total: u128 = cands.iter().map(|c| c.notional as u128).sum();
    if pool.sol_reserve > 0 {
        let impact_bps = total * 10_000 / pool.sol_reserve as u128;
        if impact_bps > IMPACT_CAP_BPS as u128 {
            let mut kept = Vec::new();
            for mut c in cands {
                c.notional =
                    ((c.notional as u128) * IMPACT_CAP_BPS as u128 / impact_bps) as u64;
                if c.notional < *DUST_FLOOR_LAMPORTS {
                    db.insert_fill(&skip_dust_row(&fill, &c.owner_s, c.notional))?;
                } else {
                    kept.push(c);
                }
            }
            cands = kept;
        }
    }

    // Fairness ordering.
    cands.sort_by_key(|c| fairness_key(&fill.sig, &c.owner));

    let mut jobs = Vec::with_capacity(cands.len());
    for c in cands {
        let vault_pda = chain.vault_pda_for(&c.owner);
        let referrer = db_vault_referrer(db, &c.owner_s)?;
        jobs.push(CopyJob {
            fill: fill.clone(),
            sid: fill.sid,
            vault_owner: c.owner,
            vault_pda,
            referrer,
            side: Side::Buy,
            mint: fill.mint,
            amount_in: c.notional,
            priority_exit: false,
        });
    }
    Ok(jobs)
}

async fn fan_out_sells(fill: Arc<LeaderFill>, chain: &Chain, db: &Db) -> Result<Vec<CopyJob>> {
    // Sells mirror for EVERY holder — active or paused or exit-requested.
    // Only Config.paused halts sells, and that is enforced in exec.rs so the
    // resume sweep can find the skipped exits (A5).
    let leader_pre = fill.leader_pre_qty;
    if leader_pre == 0 {
        return Ok(Vec::new());
    }
    let leader_sold = fill.leader_token_qty();
    // Leader exit ≥98% → mirror sells 100% (PRD §2.3).
    let full_exit = (leader_sold as u128) * 10_000 >= (leader_pre as u128) * FULL_EXIT_BPS as u128;

    let mint_s = fill.mint.to_string();
    let mut holders: Vec<(Pubkey, String, u64)> = Vec::new();
    for p in db.positions_for_sid(fill.sid)? {
        if p.mint != mint_s || p.qty == 0 {
            continue;
        }
        let owner = match Pubkey::from_str(&p.vault) {
            Ok(o) => o,
            Err(_) => continue,
        };
        let sell_q = if full_exit {
            p.qty
        } else {
            // sell_q_i = user_qty_i × leader_sell_q / leader_pre_q (floor).
            (((p.qty as u128) * leader_sold as u128) / leader_pre as u128) as u64
        };
        if sell_q == 0 {
            continue; // nothing representable to sell; position unchanged
        }
        holders.push((owner, p.vault, sell_q.min(p.qty)));
    }

    holders.sort_by_key(|(owner, _, _)| fairness_key(&fill.sig, owner));

    let mut jobs = Vec::with_capacity(holders.len());
    for (owner, owner_s, qty) in holders {
        let vault_pda = chain.vault_pda_for(&owner);
        let referrer = db_vault_referrer(db, &owner_s)?;
        jobs.push(CopyJob {
            fill: fill.clone(),
            sid: fill.sid,
            vault_owner: owner,
            vault_pda,
            referrer,
            side: Side::Sell,
            mint: fill.mint,
            amount_in: qty,
            priority_exit: false,
        });
    }
    Ok(jobs)
}

// -- tiny mirror readers kept here (avoid widening Db's public surface) ------

fn db_sub_row(db: &Db, owner: &str, sid: u16) -> Result<Option<(u64, u64)>> {
    // allocation, deployed
    let subs = db.positions_owner_sub_row(owner, sid)?;
    Ok(subs)
}

fn db_vault_referrer(db: &Db, owner: &str) -> Result<Option<Pubkey>> {
    Ok(db
        .vault_referrer(owner)?
        .and_then(|s| Pubkey::from_str(&s).ok()))
}

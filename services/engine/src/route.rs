//! Route & build (PRD §4.4, devnet same-pool path): quote against the
//! test_amm pool, apply the chase guard, derive the expected on-chain fees
//! (sells), and build a signed v0 transaction:
//!   CU limit = simulated units × 1.2, cap 400k · CU price = p75
//!   getRecentPrioritizationFees with 100k/250k µlam floors · blockhash via
//!   the 400 ms cache in send.rs.
//!
//! Mainnet (feature = "mainnet"): Jupiter route stub — compiles, returns a
//! documented error until M6. The devnet build never calls Jupiter (A3).

use anyhow::{anyhow, Result};
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_sdk::instruction::Instruction;
use solana_sdk::message::{v0, VersionedMessage};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Keypair;
use solana_sdk::signer::Signer;
use solana_sdk::transaction::VersionedTransaction;

use crate::chain::Chain;
use crate::config::{
    BUY_SLIPPAGE_BPS, CHASE_GUARD_DEN, CHASE_GUARD_NUM, CU_LIMIT_CAP, CU_PRICE_FLOOR_BUY,
    CU_PRICE_FLOOR_SELL,
};
use crate::db::Db;
use crate::fee::{self, PositionState};
use crate::ix::{execute_copy_ix, test_amm_swap_data, CopyArgs};
use crate::send::BlockhashCache;
use crate::types::{CopyJob, Side};

/// Constant-product quote: out = floor(reserve_out × in / (reserve_in + in)).
pub fn cp_quote(reserve_in: u64, reserve_out: u64, amount_in: u64) -> u64 {
    if amount_in == 0 {
        return 0;
    }
    ((reserve_out as u128) * (amount_in as u128)
        / (reserve_in as u128 + amount_in as u128)) as u64
}

pub enum Build {
    Built(BuiltTx),
    /// Buy aborted: live quote > leader_fill × 1.03 (PRD §4.3c).
    ChaseAborted,
    /// Sell with nothing held on-chain (authoritative Ok(None) or qty 0):
    /// a proportional sell of 0 is vacuous — NOT a skipped sell. The stale
    /// mirror row (ghost) is zeroed before returning this.
    NothingHeld,
}

pub struct BuiltTx {
    pub tx: VersionedTransaction,
    /// Quoted output (buys: tokens out; sells: gross lamports out).
    pub quote_out: u64,
    pub expected_collector: u64,
    pub expected_referrer: u64,
    pub cu_limit: u32,
}

/// Build the copy transaction for one job. `cu_multiplier` = 1 on the first
/// attempt; 2 on the single §4.5 rebuild (which also re-runs the chase check
/// by calling this again).
pub async fn build_copy_tx(
    job: &CopyJob,
    chain: &Chain,
    db: &Db,
    executor: &Keypair,
    bhcache: &BlockhashCache,
    cu_multiplier: u64,
) -> Result<Build> {
    let pool = chain.pool(&job.mint).await?;
    let mut amount_in = job.amount_in;
    let (quote_out, min_out, expected_collector, expected_referrer, sol_to_token) = match job.side
    {
        Side::Buy => {
            let out = cp_quote(pool.sol_reserve, pool.token_reserve, job.amount_in);
            if out == 0 {
                return Err(anyhow!("zero-output buy quote (pool too shallow)"));
            }
            // Chase guard: live effective price vs leader fill × 1.03.
            let live_price = job.amount_in as f64 / out as f64;
            let limit = job.fill.leader_fill_price * CHASE_GUARD_NUM as f64 / CHASE_GUARD_DEN as f64;
            if !job.priority_exit && live_price > limit {
                return Ok(Build::ChaseAborted);
            }
            let min_out = out - (out as u128 * BUY_SLIPPAGE_BPS as u128 / 10_000) as u64;
            // Buys never fee (PRD §1.1).
            (out, min_out, 0u64, 0u64, true)
        }
        Side::Sell => {
            // Expected fees re-derived exactly as the program will (§3.3.5):
            // authoritative wac/loss_carry from the chain, mirror as fallback.
            let Some((pos_state, loss_carry)) = sell_fee_inputs(job, chain, db).await? else {
                return Ok(Build::NothingHeld);
            };
            // §2.3 fidelity against CHAIN truth: re-derive the proportional
            // sell from the real position, not the (possibly stale) mirror
            // that sized the job. Priority exits (sweeps, honeypot, unsub)
            // sell exactly what they were sized to — clamp only.
            if job.priority_exit {
                amount_in = job.amount_in.min(pos_state.qty);
            } else {
                let pre = job.fill.leader_pre_qty;
                let sold = job.fill.leader_token_qty();
                if pre > 0 {
                    let full_exit = (sold as u128) * 10_000
                        >= (pre as u128) * crate::config::FULL_EXIT_BPS as u128;
                    amount_in = if full_exit {
                        pos_state.qty
                    } else {
                        (((pos_state.qty as u128) * sold as u128) / pre as u128) as u64
                    };
                } else {
                    amount_in = job.amount_in.min(pos_state.qty);
                }
                amount_in = amount_in.min(pos_state.qty);
            }
            if amount_in == 0 {
                return Ok(Build::NothingHeld);
            }
            let gross = cp_quote(pool.token_reserve, pool.sol_reserve, amount_in);
            let min_out =
                gross - (gross as u128 * crate::config::SELL_SLIPPAGE_BPS as u128 / 10_000) as u64;
            let (_, outcome) = fee::apply_sell(
                pos_state,
                amount_in,
                gross,
                loss_carry,
                job.referrer.is_some(),
                chain.cfg.perf_bps,
                chain.cfg.referral_bps,
            )?;
            (gross, min_out, outcome.to_collector, outcome.to_referrer, false)
        }
    };

    let cfg_acc = chain.config_acc().await?;
    let args = CopyArgs {
        sid: job.sid,
        side: job.side,
        amount_in,
        min_out,
        expected_collector_fee: expected_collector,
        expected_referrer_fee: expected_referrer,
        cpi_data: test_amm_swap_data(sol_to_token, amount_in, min_out),
    };
    let copy_ix = execute_copy_ix(
        &chain.cfg.program_id,
        &chain.cfg.test_amm_id,
        &executor.pubkey(),
        &cfg_acc.fee_collector,
        &job.vault_owner,
        job.referrer.as_ref(),
        &job.mint,
        &args,
    );

    // CU limit via simulation × 1.2 (cap 400k), then × the rebuild multiplier
    // on the price. CU price = p75 recent prioritization fees with floors.
    let blockhash = bhcache.get(&chain.rpc).await?;
    let sim_units = simulate_units(chain, executor, &copy_ix, blockhash).await;
    let cu_limit = sim_units
        .map(|u| ((u as f64 * 1.2) as u32).min(CU_LIMIT_CAP))
        .unwrap_or(CU_LIMIT_CAP);
    let floor = match job.side {
        Side::Buy => CU_PRICE_FLOOR_BUY,
        Side::Sell => CU_PRICE_FLOOR_SELL,
    };
    let cu_price = p75_priority_fee(chain).await.unwrap_or(0).max(floor) * cu_multiplier;

    let ixs = vec![
        ComputeBudgetInstruction::set_compute_unit_limit(cu_limit),
        ComputeBudgetInstruction::set_compute_unit_price(cu_price),
        copy_ix,
    ];
    let msg = v0::Message::try_compile(&executor.pubkey(), &ixs, &[], blockhash)?;
    let tx = VersionedTransaction::try_new(VersionedMessage::V0(msg), &[executor])?;

    Ok(Build::Built(BuiltTx { tx, quote_out, expected_collector, expected_referrer, cu_limit }))
}

async fn sell_fee_inputs(
    job: &CopyJob,
    chain: &Chain,
    db: &Db,
) -> Result<Option<(PositionState, u64)>> {
    let owner_s = job.vault_owner.to_string();
    let mint_s = job.mint.to_string();
    let pos = match chain.position(&job.vault_owner, job.sid, &job.mint).await {
        Ok(Some(p)) => {
            // Keep the mirror honest with chain truth (heals stale-high rows).
            db.upsert_position(&owner_s, job.sid, &mint_s, p.qty, p.wac)?;
            PositionState { qty: p.qty, wac: p.wac }
        }
        Ok(None) => {
            // Nothing held per this read — but if the MIRROR disagrees this
            // may be replica lag right after a landed buy: re-read once before
            // trusting None. Only a CONFIRMED double-None zeroes the mirror
            // and turns the sell vacuous; a recovered read proceeds normally.
            let mirror_held = db.get_position(&owner_s, job.sid, &mint_s)?.filter(|(q, _)| *q > 0);
            if let Some((mq, mw)) = mirror_held {
                let loss_carry = match chain.subscription(&job.vault_owner, job.sid).await {
                    Ok(Some(s)) => s.loss_carry,
                    _ => 0,
                };
                match chain.position(&job.vault_owner, job.sid, &job.mint).await {
                    Ok(Some(p)) => {
                        db.upsert_position(&owner_s, job.sid, &mint_s, p.qty, p.wac)?;
                        return Ok(Some((PositionState { qty: p.qty, wac: p.wac }, loss_carry)));
                    }
                    // Err on the re-read is NOT a confirmed double-None: sell
                    // from the mirror estimate rather than dropping a real
                    // sell ("sells are never skipped" beats mirror precision).
                    Err(_) => {
                        return Ok(Some((PositionState { qty: mq, wac: mw }, loss_carry)));
                    }
                    Ok(None) => {} // confirmed double-None — fall through to zeroing
                }
            }
            // Authoritative: nothing held on-chain. Zero any ghost mirror row
            // so fanout stops sizing sells from it, and report vacuous.
            if db.get_position(&owner_s, job.sid, &mint_s)?.is_some() {
                db.upsert_position(&owner_s, job.sid, &mint_s, 0, 0)?;
            }
            return Ok(None);
        }
        Err(_) => {
            // RPC failure only — mirror is the best available estimate.
            let (qty, wac) = db
                .get_position(&owner_s, job.sid, &mint_s)?
                .ok_or_else(|| anyhow!("no position (chain or mirror) for sell {owner_s}/{}/{mint_s}", job.sid))?;
            PositionState { qty, wac }
        }
    };
    let loss_carry = match chain.subscription(&job.vault_owner, job.sid).await {
        Ok(Some(s)) => s.loss_carry,
        _ => 0,
    };
    Ok(Some((pos, loss_carry)))
}

async fn simulate_units(
    chain: &Chain,
    executor: &Keypair,
    copy_ix: &Instruction,
    blockhash: solana_sdk::hash::Hash,
) -> Option<u64> {
    let msg = v0::Message::try_compile(&executor.pubkey(), &[copy_ix.clone()], &[], blockhash).ok()?;
    let tx = VersionedTransaction::try_new(VersionedMessage::V0(msg), &[executor]).ok()?;
    let sim = chain
        .rpc
        .once("simulate_transaction", || chain.rpc.client.simulate_transaction(&tx))
        .await
        .ok()?;
    sim.value.units_consumed
}

async fn p75_priority_fee(chain: &Chain) -> Option<u64> {
    let addrs = [chain.cfg.program_id];
    let fees = chain
        .rpc
        .once("get_recent_prioritization_fees", || {
            chain.rpc.client.get_recent_prioritization_fees(&addrs)
        })
        .await
        .ok()?;
    if fees.is_empty() {
        return None;
    }
    let mut v: Vec<u64> = fees.iter().map(|f| f.prioritization_fee).collect();
    v.sort_unstable();
    Some(v[(v.len() - 1) * 3 / 4])
}

// ---- mainnet stubs (PRD §11) -----------------------------------------------

#[cfg(feature = "mainnet")]
pub async fn build_jupiter_route(_job: &CopyJob) -> Result<Build> {
    Err(anyhow!(
        "Jupiter fallback routing is an M6 mainnet deliverable (PRD §11); \
         the devnet build covers all pools via the same-pool test_amm builder"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cp_quote_floors() {
        // out = floor(out_r*in/(in_r+in)) — INTERFACES §3.
        assert_eq!(cp_quote(100, 100, 10), 9); // 100*10/110 = 9.09 → 9
        assert_eq!(cp_quote(1, 1, 0), 0);
        // symmetric large-value sanity
        assert_eq!(cp_quote(1_000_000, 2_000_000, 1_000_000), 1_000_000);
    }
}

//! Extract (PRD §4.2) — balance diff, NEVER instruction parsing.
//!
//! Δ_SOL = post − pre (+ fee when the leader paid it); Δ_m per mint from
//! pre/post token balances owned by the leader. One mint ↑ & SOL ↓ → BUY;
//! one mint ↓ & SOL ↑ → SELL. Discards (the traps):
//!   - |Δ_SOL| < 0.01 SOL
//!   - > 2 mints changed (LP ops)
//!   - token moved with Δ_SOL ≈ 0 (transfer / airdrop — phantom-copy trap)
//!   - stable / wSOL legs (wSOL excluded from mint deltas)

use anyhow::{anyhow, Result};
use solana_sdk::pubkey::Pubkey;
use solana_transaction_status::option_serializer::OptionSerializer;
use solana_transaction_status::{
    EncodedConfirmedTransactionWithStatusMeta, EncodedTransaction, UiMessage, UiTransactionTokenBalance,
};
use std::collections::HashMap;
use std::str::FromStr;

use crate::config::{EXTRACT_MIN_SOL_DELTA, WSOL_MINT};
use crate::detect::Detected;
use crate::types::{LeaderFill, Side};

/// Account keys of the transaction in index order, including any loaded
/// (address-table) addresses appended writable-first per meta.
pub fn account_keys(tx: &EncodedConfirmedTransactionWithStatusMeta) -> Result<Vec<Pubkey>> {
    // Prefer decoding the raw transaction (base64 encoding requested).
    if let Some(vt) = tx.transaction.transaction.decode() {
        let mut keys: Vec<Pubkey> = vt.message.static_account_keys().to_vec();
        if let Some(meta) = &tx.transaction.meta {
            if let OptionSerializer::Some(loaded) = &meta.loaded_addresses {
                for k in &loaded.writable {
                    keys.push(Pubkey::from_str(k)?);
                }
                for k in &loaded.readonly {
                    keys.push(Pubkey::from_str(k)?);
                }
            }
        }
        return Ok(keys);
    }
    // Json fallback.
    if let EncodedTransaction::Json(ui) = &tx.transaction.transaction {
        let keys: Vec<String> = match &ui.message {
            UiMessage::Raw(raw) => raw.account_keys.clone(),
            UiMessage::Parsed(p) => p.account_keys.iter().map(|k| k.pubkey.clone()).collect(),
        };
        return keys.iter().map(|k| Pubkey::from_str(k).map_err(Into::into)).collect();
    }
    Err(anyhow!("cannot decode transaction account keys"))
}

pub fn token_balances_by_mint(
    balances: &OptionSerializer<Vec<UiTransactionTokenBalance>>,
    owner: &str,
) -> HashMap<String, i128> {
    let mut out = HashMap::new();
    if let OptionSerializer::Some(list) = balances {
        for b in list {
            let owner_match = matches!(&b.owner, OptionSerializer::Some(o) if o == owner);
            if !owner_match {
                continue;
            }
            let amt: i128 = b.ui_token_amount.amount.parse().unwrap_or(0);
            *out.entry(b.mint.clone()).or_insert(0) += amt;
        }
    }
    out
}

/// Classify one detected leader transaction. `Ok(None)` = deliberately
/// discarded (trap / dust / not-a-swap); `Err` = fetch/decode problem.
pub fn classify(
    det: &Detected,
    tx: &EncodedConfirmedTransactionWithStatusMeta,
) -> Result<Option<LeaderFill>> {
    let meta = tx
        .transaction
        .meta
        .as_ref()
        .ok_or_else(|| anyhow!("tx {} has no meta", det.signature))?;
    if meta.err.is_some() {
        return Ok(None);
    }
    let keys = account_keys(tx)?;
    let leader_idx = keys
        .iter()
        .position(|k| *k == det.leader)
        .ok_or_else(|| anyhow!("leader {} not in tx {} keys", det.leader, det.signature))?;

    // Δ_SOL, fee-adjusted: the fee is paid by index 0; add it back when the
    // leader is the payer so the swap leg alone is measured (PRD §4.2).
    let pre = *meta
        .pre_balances
        .get(leader_idx)
        .ok_or_else(|| anyhow!("pre_balances too short"))? as i128;
    let post = *meta
        .post_balances
        .get(leader_idx)
        .ok_or_else(|| anyhow!("post_balances too short"))? as i128;
    let mut sol_delta = post - pre;
    if leader_idx == 0 {
        sol_delta += meta.fee as i128;
    }

    // Per-mint leader-owned token deltas, wSOL excluded (stable/wSOL legs).
    let owner = det.leader.to_string();
    let pre_tok = token_balances_by_mint(&meta.pre_token_balances, &owner);
    let post_tok = token_balances_by_mint(&meta.post_token_balances, &owner);
    let mut deltas: HashMap<String, i128> = HashMap::new();
    for (mint, amt) in &post_tok {
        deltas.insert(mint.clone(), *amt - pre_tok.get(mint).copied().unwrap_or(0));
    }
    for (mint, amt) in &pre_tok {
        deltas.entry(mint.clone()).or_insert(-*amt);
    }
    deltas.retain(|mint, d| *d != 0 && mint != WSOL_MINT);

    // Traps.
    if deltas.len() > 2 {
        return Ok(None); // LP op
    }
    if deltas.len() != 1 {
        return Ok(None); // no single-mint swap shape (0 or 2 mints)
    }
    let (mint_str, token_delta) = deltas.into_iter().next().expect("len checked");
    if sol_delta.unsigned_abs() < EXTRACT_MIN_SOL_DELTA as u128 {
        // Covers both the dust discard and the phantom-copy trap
        // (token moved with Δ_SOL ≈ 0 — transfer/airdrop).
        return Ok(None);
    }

    let side = match (sol_delta < 0, token_delta > 0) {
        (true, true) => Side::Buy,
        (false, false) => Side::Sell,
        _ => return Ok(None), // token and SOL moved the same direction — not a swap
    };

    let mint = Pubkey::from_str(&mint_str)?;
    let pre_qty = pre_tok.get(&mint_str).copied().unwrap_or(0).max(0) as u64;
    let post_qty = post_tok.get(&mint_str).copied().unwrap_or(0).max(0) as u64;
    let token_abs = token_delta.unsigned_abs();
    if token_abs == 0 {
        return Ok(None);
    }
    let leader_fill_price = sol_delta.unsigned_abs() as f64 / token_abs as f64;

    Ok(Some(LeaderFill {
        leader: det.leader,
        sid: det.sid,
        sig: det.signature.clone(),
        slot: det.slot,
        ts: tx.block_time.unwrap_or(0),
        detect_ms: det.detect_ms,
        side,
        mint,
        sol_delta,
        token_delta,
        leader_fill_price,
        leader_pre_qty: pre_qty,
        leader_post_qty: post_qty,
    }))
}

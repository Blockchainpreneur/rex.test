//! Engine-side mirror of the shared fee math (PRD §1.1; source of truth is
//! `programs/rexfun_vault/src/fee.rs`, TS mirror `packages/shared/src/feeMath.ts`).
//! All divisions floor. Kept in lockstep with both — any change there must land
//! here too (CLAUDE.md: fee-math edits require invariants green and unchanged).

use anyhow::{anyhow, Result};

pub const WAC_SCALE: u128 = 1_000_000_000; // wac ×1e9

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PositionState {
    pub qty: u64,
    pub wac: u128, // ×1e9 lamports per token unit
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SellOutcome {
    pub realized: i128, // signed lamports
    pub taxable: u64,
    pub to_collector: u64,
    pub to_referrer: u64,
    pub user_credit: u64,
    pub loss_carry_after: u64,
}

/// BUY q for N lamports: `wac = floor((qty*wac + N*1e9)/(qty+q)); qty += q`
pub fn apply_buy(pos: PositionState, qty: u64, lamports_in: u64) -> Result<PositionState> {
    if qty == 0 {
        return Ok(pos);
    }
    let num = (pos.qty as u128)
        .checked_mul(pos.wac)
        .and_then(|v| v.checked_add((lamports_in as u128).checked_mul(WAC_SCALE)?))
        .ok_or_else(|| anyhow!("fee::apply_buy overflow (qty={qty}, in={lamports_in})"))?;
    let den = (pos.qty as u128)
        .checked_add(qty as u128)
        .ok_or_else(|| anyhow!("fee::apply_buy qty overflow"))?;
    Ok(PositionState { qty: pos.qty.checked_add(qty).ok_or_else(|| anyhow!("fee::apply_buy qty overflow"))?, wac: num / den })
}

/// SELL q for gross P lamports (PRD §1.1 v2). `perf_bps` is the TOTAL fee on
/// taxable (env default 3000); on referred vaults the referrer's `referral_bps`
/// comes OUT of it. I1: user_credit + to_collector + to_referrer == P exact (A7).
pub fn apply_sell(
    pos: PositionState,
    qty: u64,
    gross_lamports: u64,
    loss_carry: u64,
    has_referrer: bool,
    perf_bps: u64,
    referral_bps: u64,
) -> Result<(PositionState, SellOutcome)> {
    if qty > pos.qty {
        return Err(anyhow!("fee::apply_sell qty {qty} > position qty {}", pos.qty));
    }
    let basis = ((qty as u128).checked_mul(pos.wac).ok_or_else(|| anyhow!("fee::apply_sell basis overflow"))?
        / WAC_SCALE) as i128;
    let realized = gross_lamports as i128 - basis;

    let (taxable, to_collector, to_referrer, loss_carry_after);
    if realized > 0 {
        let realized_u = realized as u128;
        let t = realized_u.saturating_sub(loss_carry as u128);
        taxable = u64::try_from(t).map_err(|_| anyhow!("fee::apply_sell taxable overflow"))?;
        let collector_bps = if has_referrer { perf_bps.saturating_sub(referral_bps) } else { perf_bps };
        to_collector = ((taxable as u128 * collector_bps as u128) / 10_000) as u64;
        to_referrer = if has_referrer { ((taxable as u128 * referral_bps as u128) / 10_000) as u64 } else { 0 };
        loss_carry_after = loss_carry - loss_carry.min(u64::try_from(realized_u.min(u64::MAX as u128)).unwrap_or(u64::MAX));
    } else {
        taxable = 0;
        to_collector = 0;
        to_referrer = 0;
        loss_carry_after = loss_carry
            .checked_add(u64::try_from(-realized).map_err(|_| anyhow!("fee::apply_sell loss overflow"))?)
            .ok_or_else(|| anyhow!("fee::apply_sell loss_carry overflow"))?;
    }
    let fees = to_collector
        .checked_add(to_referrer)
        .ok_or_else(|| anyhow!("fee::apply_sell fee overflow"))?;
    let user_credit = gross_lamports
        .checked_sub(fees)
        .ok_or_else(|| anyhow!("fee::apply_sell fees {fees} exceed gross {gross_lamports}"))?;

    let remaining = pos.qty - qty;
    let new_pos = PositionState { qty: remaining, wac: if remaining == 0 { 0 } else { pos.wac } };
    Ok((new_pos, SellOutcome { realized, taxable, to_collector, to_referrer, user_credit, loss_carry_after }))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOL: u64 = 1_000_000_000;

    /// PRD §1.2 vectors, §1.1 v2 economics (total 3000 bps; referral 500 FROM it).
    #[test]
    fn vectors_t1_t2_t3() {
        // T1: buy 0.4 SOL of tokens (say 400 units at 0.001 SOL) → sell all, gross 0.3.
        let pos = apply_buy(PositionState { qty: 0, wac: 0 }, 400, 4 * SOL / 10).unwrap();
        let (pos, o) = apply_sell(pos, 400, 3 * SOL / 10, 0, true, 3000, 500).unwrap();
        assert_eq!(o.realized, -(SOL as i128) / 10);
        assert_eq!(o.loss_carry_after, SOL / 10);
        assert_eq!(o.to_collector + o.to_referrer, 0);
        assert_eq!(pos.qty, 0);

        // T2: buy 0.5 → sell gross 1.1 with carry 0.1 ⇒ taxable 0.5,
        // collector 0.125 (2500 bps referred), referrer 0.025, credit 0.950.
        let pos = apply_buy(PositionState { qty: 0, wac: 0 }, 500, 5 * SOL / 10).unwrap();
        let (_, o) = apply_sell(pos, 500, 11 * SOL / 10, SOL / 10, true, 3000, 500).unwrap();
        assert_eq!(o.realized, 6 * SOL as i128 / 10);
        assert_eq!(o.taxable, 5 * SOL / 10);
        assert_eq!(o.to_collector, 125 * SOL / 1000);
        assert_eq!(o.to_referrer, 25 * SOL / 1000);
        assert_eq!(o.user_credit, 950 * SOL / 1000);
        assert_eq!(o.loss_carry_after, 0);
        // I1
        assert_eq!(o.user_credit + o.to_collector + o.to_referrer, 11 * SOL / 10);

        // Non-referred same path: collector 0.150 (full 3000 bps), credit 0.950
        // — the user pays the SAME total either way (§1.1 v2).
        let pos = apply_buy(PositionState { qty: 0, wac: 0 }, 500, 5 * SOL / 10).unwrap();
        let (_, o) = apply_sell(pos, 500, 11 * SOL / 10, SOL / 10, false, 3000, 500).unwrap();
        assert_eq!(o.to_collector, 150 * SOL / 1000);
        assert_eq!(o.to_referrer, 0);
        assert_eq!(o.user_credit, 950 * SOL / 1000);

        // T3 (A8): realized 0.05 with carry 0.1 ⇒ fees 0, carry 0.05.
        let pos = apply_buy(PositionState { qty: 0, wac: 0 }, 100, SOL / 10).unwrap();
        let (_, o) = apply_sell(pos, 100, 15 * SOL / 100, SOL / 10, true, 3000, 500).unwrap();
        assert_eq!(o.realized, 5 * SOL as i128 / 100);
        assert_eq!(o.taxable, 0);
        assert_eq!(o.to_collector + o.to_referrer, 0);
        assert_eq!(o.loss_carry_after, 5 * SOL / 100);
    }

    #[test]
    fn wac_floor_and_partial_sell() {
        // 3 tokens for 10 lamports → wac floors.
        let pos = apply_buy(PositionState { qty: 0, wac: 0 }, 3, 10).unwrap();
        assert_eq!(pos.wac, 10u128 * WAC_SCALE / 3);
        let (pos2, _) = apply_sell(pos, 1, 100, 0, false, 2000, 500).unwrap();
        assert_eq!(pos2.qty, 2);
        assert_eq!(pos2.wac, pos.wac); // wac unchanged on partial sell
    }
}

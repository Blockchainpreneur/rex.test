//! Pure fee math — PRD §1.1, all divisions floor. NO anchor deps: this module
//! is the proptest target (tests/invariants) and the source of truth mirrored
//! by packages/shared/src/feeMath.ts and services/engine/src/fee.rs.
//! Keep the three in lockstep.

pub const WAC_SCALE: u128 = 1_000_000_000; // wac ×1e9
pub const PERF_BPS: u128 = 3_000; // TOTAL performance fee bps on taxable (§1.1 v2)
pub const REFERRAL_BPS: u128 = 500; // referrer share, paid FROM the total (referred vaults)
pub const BPS_DENOM: u128 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeeError {
    Overflow,
    InsufficientQty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PositionState {
    pub qty: u64,
    pub wac: u128, // lamports per token ×1e9
}

impl PositionState {
    pub const EMPTY: PositionState = PositionState { qty: 0, wac: 0 };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SellOutcome {
    pub realized: i128, // signed lamports
    pub taxable: u64,
    pub to_collector: u64,
    pub to_referrer: u64,
    pub user_credit: u64,
    pub loss_carry_after: u64,
    /// floor(qty × wac / 1e9) — cost basis of the sold quantity (deployed decrement).
    pub basis: u64,
    pub pos: PositionState,
}

/// BUY q tokens for `lamports_in`:
/// `wac = floor((qty*wac + N*1e9)/(qty+q)); qty += q`
pub fn apply_buy(pos: PositionState, qty: u64, lamports_in: u64) -> Result<PositionState, FeeError> {
    if qty == 0 {
        return Ok(pos);
    }
    let num = (pos.qty as u128)
        .checked_mul(pos.wac)
        .ok_or(FeeError::Overflow)?
        .checked_add(
            (lamports_in as u128)
                .checked_mul(WAC_SCALE)
                .ok_or(FeeError::Overflow)?,
        )
        .ok_or(FeeError::Overflow)?;
    let den = pos.qty as u128 + qty as u128; // both u64 → cannot overflow u128
    Ok(PositionState {
        qty: pos.qty.checked_add(qty).ok_or(FeeError::Overflow)?,
        wac: num / den, // floor
    })
}

/// SELL q tokens for gross P lamports (PRD §1.1):
/// ```text
/// realized = P − floor(q*wac/1e9)                          // signed
/// if realized > 0:
///     taxable      = max(0, realized − loss_carry)
///     to_collector = floor(taxable*(3000 − (referrer?500:0))/10_000)
///     to_referrer  = referrer ? floor(taxable*500/10_000) : 0   // total 30% always
///     loss_carry  −= min(loss_carry, realized)
/// else: fees = 0; loss_carry += (−realized)
/// user_credit = P − to_collector − to_referrer             // dust → user (A7)
/// ```
pub fn apply_sell(
    pos: PositionState,
    qty: u64,
    gross: u64,
    loss_carry: u64,
    has_referrer: bool,
) -> Result<SellOutcome, FeeError> {
    if qty > pos.qty {
        return Err(FeeError::InsufficientQty);
    }
    let basis128 = (qty as u128).checked_mul(pos.wac).ok_or(FeeError::Overflow)? / WAC_SCALE;
    let basis: u64 = basis128.try_into().map_err(|_| FeeError::Overflow)?;
    let realized: i128 = gross as i128 - basis as i128;

    let (taxable, to_collector, to_referrer, loss_carry_after);
    if realized > 0 {
        let realized_u = realized as u128; // ≤ gross ⇒ fits
        let carry = loss_carry as u128;
        let taxable128 = realized_u.saturating_sub(carry);
        taxable = taxable128 as u64; // ≤ realized ≤ gross ⇒ fits u64
        // §1.1 v2 (user directive 2026-08-04): the user always pays PERF_BPS
        // total; on referred vaults the referrer's cut comes OUT of it.
        let collector_bps = if has_referrer { PERF_BPS - REFERRAL_BPS } else { PERF_BPS };
        to_collector = ((taxable as u128 * collector_bps) / BPS_DENOM) as u64;
        to_referrer = if has_referrer {
            ((taxable as u128 * REFERRAL_BPS) / BPS_DENOM) as u64
        } else {
            0
        };
        loss_carry_after = loss_carry - core::cmp::min(loss_carry as u128, realized_u) as u64;
    } else {
        taxable = 0;
        to_collector = 0;
        to_referrer = 0;
        loss_carry_after = loss_carry
            .checked_add(
                u64::try_from(-realized).map_err(|_| FeeError::Overflow)?,
            )
            .ok_or(FeeError::Overflow)?;
    }

    // I1 exact by construction (A7): dust from both floors stays with the user.
    let user_credit = gross
        .checked_sub(to_collector)
        .and_then(|v| v.checked_sub(to_referrer))
        .ok_or(FeeError::Overflow)?;

    let remaining = pos.qty - qty;
    Ok(SellOutcome {
        realized,
        taxable,
        to_collector,
        to_referrer,
        user_credit,
        loss_carry_after,
        basis,
        pos: PositionState {
            qty: remaining,
            wac: if remaining == 0 { 0 } else { pos.wac },
        },
    })
}

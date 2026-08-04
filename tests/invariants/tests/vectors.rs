//! PRD §1.2 test vectors — verbatim, lamport-exact (gate M1).
//! Referred, 1 SOL alloc:
//!   T1 buy 0.4 → sell gross 0.3 ⇒ realized −0.1, carry 0.1, fees 0.
//!   T2 buy 0.5 → sell gross 1.1 ⇒ realized 0.6, taxable 0.5,
//!      collector 0.100, referrer 0.025, user_credit 0.975, carry 0.
//!   Non-referred same path: collector 0.100, referrer 0, credit 1.000.
//!   T3 sell realized 0.05 with carry 0.1 ⇒ fees 0, carry 0.05 (A8).

use rexfun_vault::fee::{apply_buy, apply_sell, PositionState};

const SOL: u64 = 1_000_000_000;

/// Quantities chosen so every floor division is exact — the vector amounts are
/// pinned to the lamport.
const Q1: u64 = 400_000; // 0.4 SOL ⇒ wac = 1e12 exactly
const Q2: u64 = 500_000; // 0.5 SOL ⇒ wac = 1e12 exactly

#[test]
fn t1_losing_sell_builds_carry_no_fee() {
    let pos = apply_buy(PositionState::EMPTY, Q1, 4 * SOL / 10).unwrap();
    assert_eq!(pos.qty, Q1);
    assert_eq!(pos.wac, 1_000_000_000_000u128); // 0.4e9 ×1e9 / 4e5

    let out = apply_sell(pos, Q1, 3 * SOL / 10, 0, true).unwrap();
    assert_eq!(out.realized, -(SOL as i128) / 10); // −0.1 SOL
    assert_eq!(out.taxable, 0);
    assert_eq!(out.to_collector, 0);
    assert_eq!(out.to_referrer, 0);
    assert_eq!(out.user_credit, 3 * SOL / 10); // full gross to user
    assert_eq!(out.loss_carry_after, SOL / 10); // carry 0.1
    assert_eq!(out.pos.qty, 0);
    assert_eq!(out.pos.wac, 0);
}

#[test]
fn t2_referred_profit_nets_carry_and_splits_25_5() {
    // Continues T1: carry = 0.1 SOL.
    let pos = apply_buy(PositionState::EMPTY, Q2, 5 * SOL / 10).unwrap();
    assert_eq!(pos.wac, 1_000_000_000_000u128);

    let out = apply_sell(pos, Q2, 11 * SOL / 10, SOL / 10, true).unwrap();
    assert_eq!(out.realized, 6 * (SOL as i128) / 10); // 0.6
    assert_eq!(out.taxable, 5 * SOL / 10); // 0.5 after 0.1 carry
    // §1.1 v2: total 3000 bps — referred splits 2500 collector + 500 referrer.
    assert_eq!(out.to_collector, 125 * SOL / 1000); // 0.125
    assert_eq!(out.to_referrer, 25 * SOL / 1000); // 0.025
    assert_eq!(out.user_credit, 950 * SOL / 1000); // 0.950
    assert_eq!(out.loss_carry_after, 0);
    // I1 exact:
    assert_eq!(out.user_credit + out.to_collector + out.to_referrer, 11 * SOL / 10);
}

#[test]
fn t2_non_referred_same_path() {
    let pos = apply_buy(PositionState::EMPTY, Q2, 5 * SOL / 10).unwrap();
    let out = apply_sell(pos, Q2, 11 * SOL / 10, SOL / 10, false).unwrap();
    // §1.1 v2: non-referred pays the same 3000 bps total.
    assert_eq!(out.to_collector, 150 * SOL / 1000); // 0.150
    assert_eq!(out.to_referrer, 0);
    assert_eq!(out.user_credit, 950 * SOL / 1000); // 0.950
    assert_eq!(out.loss_carry_after, 0);
}

#[test]
fn t3_carry_absorbs_gain_a8() {
    // Sell with realized 0.05 while carry = 0.1 ⇒ fees 0, carry 0.05.
    let pos = apply_buy(PositionState::EMPTY, Q2, 5 * SOL / 10).unwrap();
    let out = apply_sell(pos, Q2, 55 * SOL / 100, SOL / 10, true).unwrap();
    assert_eq!(out.realized, 5 * (SOL as i128) / 100); // +0.05
    assert_eq!(out.taxable, 0);
    assert_eq!(out.to_collector, 0);
    assert_eq!(out.to_referrer, 0);
    assert_eq!(out.user_credit, 55 * SOL / 100);
    assert_eq!(out.loss_carry_after, 5 * SOL / 100); // 0.05 remains
}

#[test]
fn buy_wac_floors() {
    // Mixed-price buys: wac = floor((qty*wac + N*1e9)/(qty+q)).
    let p1 = apply_buy(PositionState::EMPTY, 3, 10).unwrap();
    // wac = floor(10e9/3) = 3_333_333_333
    assert_eq!(p1.wac, 3_333_333_333);
    let p2 = apply_buy(p1, 3, 5).unwrap();
    // (3×3_333_333_333 + 5e9) / 6 = (9_999_999_999 + 5_000_000_000)/6 = floor(14_999_999_999/6)
    assert_eq!(p2.wac, 2_499_999_999);
    assert_eq!(p2.qty, 6);
}

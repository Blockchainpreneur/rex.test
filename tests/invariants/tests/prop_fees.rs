//! Property tests over the pure fee module (PRD §1.3, gate M1: 10⁵ cases).
//! Covers the arithmetic halves of I1–I4; the custody/program halves (I5–I8)
//! live in the litesvm + whitelist suites.
//!
//! Case count: 100_000 per property as pinned by the PRD (pure integer math —
//! fast). Override with PROPTEST_CASES for quick local runs.

use proptest::prelude::*;
use rexfun_vault::fee::{apply_buy, apply_sell, PositionState};

#[derive(Debug, Clone)]
enum Op {
    /// (token qty, lamports spent)
    Buy(u64, u64),
    /// (fraction of held qty in bps 1..=10000, gross as bps of basis 0..=30000)
    Sell(u16, u32),
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        (1u64..1_000_000_000_000, 1u64..1_000_000_000_000).prop_map(|(q, l)| Op::Buy(q, l)),
        (1u16..=10_000, 0u32..=30_000).prop_map(|(f, g)| Op::Sell(f, g)),
    ]
}

/// Run a sequence, asserting I1–I4 on every sell. Returns
/// (collector_transfer_count, taxable_sell_count, referrer_transfer_count).
fn run(ops: &[Op], has_referrer: bool) -> (u64, u64, u64) {
    let mut pos = PositionState::EMPTY;
    let mut carry: u64 = 0;
    let (mut collector_transfers, mut taxable_sells, mut referrer_transfers) = (0u64, 0u64, 0u64);

    for op in ops {
        match *op {
            Op::Buy(q, l) => {
                let before = pos;
                match apply_buy(pos, q, l) {
                    Ok(p) => {
                        pos = p;
                        assert_eq!(pos.qty, before.qty + q);
                        if before.qty == 0 {
                            // fresh position: wac = floor(l*1e9/q)
                            assert_eq!(pos.wac, (l as u128) * 1_000_000_000 / q as u128);
                        }
                        // I2: buys never touch carry, never fee (no fee output exists).
                    }
                    Err(_) => return (collector_transfers, taxable_sells, referrer_transfers), // overflow rejected, never wrong
                }
            }
            Op::Sell(frac_bps, gross_bps) => {
                if pos.qty == 0 {
                    continue;
                }
                let q = ((pos.qty as u128 * frac_bps as u128) / 10_000).max(1) as u64;
                let q = q.min(pos.qty);
                let basis = ((q as u128 * pos.wac) / 1_000_000_000) as u64;
                let gross = ((basis as u128 * gross_bps as u128) / 10_000) as u64;
                let carry_before = carry;
                let out = apply_sell(pos, q, gross, carry, has_referrer).expect("sell in range");

                // I1 — conservation, exact, every sell.
                assert_eq!(
                    out.user_credit + out.to_collector + out.to_referrer,
                    gross,
                    "I1 violated"
                );

                // Fee formulas exact (floors). §1.1 v2: total 3000 bps; on
                // referred vaults the 500 bps referral comes OUT of the total.
                let collector_bps: u128 = if has_referrer { 2_500 } else { 3_000 };
                assert_eq!(out.to_collector, ((out.taxable as u128 * collector_bps) / 10_000) as u64);
                if has_referrer {
                    assert_eq!(out.to_referrer, ((out.taxable as u128 * 500) / 10_000) as u64);
                } else {
                    assert_eq!(out.to_referrer, 0, "I4: no referrer ⇒ no referral fee");
                }

                // I2 — fees zero whenever realized ≤ loss_carry.
                if out.realized <= carry_before as i128 {
                    assert_eq!(out.to_collector, 0, "I2 violated (collector)");
                    assert_eq!(out.to_referrer, 0, "I2 violated (referrer)");
                    assert_eq!(out.taxable, 0);
                }

                // I3 — carry monotonicity.
                if out.realized > 0 {
                    assert!(out.loss_carry_after <= carry_before, "I3: carry rose on profit");
                    assert_eq!(
                        out.loss_carry_after,
                        carry_before - carry_before.min(out.realized as u64)
                    );
                } else {
                    assert!(out.loss_carry_after >= carry_before, "I3: carry fell on loss");
                    assert_eq!(out.loss_carry_after, carry_before + (-out.realized) as u64);
                    assert_eq!(out.to_collector + out.to_referrer, 0, "no fee on losing sell");
                }

                // I4 — transfer counting: fees move iff taxable (mod floor dust).
                if out.taxable > 0 {
                    taxable_sells += 1;
                }
                if out.to_collector > 0 {
                    collector_transfers += 1;
                    assert!(out.taxable > 0, "I4: collector paid with zero taxable");
                }
                if out.to_referrer > 0 {
                    referrer_transfers += 1;
                    assert!(has_referrer && out.taxable > 0, "I4: referrer paid wrongly");
                }
                // Floor threshold (§1.1 v2): collector fee nonzero ⟺ taxable ≥ 4
                // (3000 bps → 4×0.30 ≥ 1; referred 2500 bps → 4×0.25 = 1).
                assert_eq!(out.to_collector > 0, out.taxable >= 4);
                if has_referrer {
                    assert_eq!(out.to_referrer > 0, out.taxable >= 20);
                }

                // basis bookkeeping (drives Subscription.deployed on-chain).
                assert_eq!(out.basis, basis);
                assert_eq!(out.pos.qty, pos.qty - q);
                if out.pos.qty == 0 {
                    assert_eq!(out.pos.wac, 0);
                }

                pos = out.pos;
                carry = out.loss_carry_after;
            }
        }
    }
    (collector_transfers, taxable_sells, referrer_transfers)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 100_000, .. ProptestConfig::default() })]

    #[test]
    fn invariants_referred(ops in prop::collection::vec(op_strategy(), 1..30)) {
        let (collector, taxable, referrer) = run(&ops, true);
        // I4 (counting): every taxable sell pays the collector unless the floor
        // zeroed it (taxable < 5); referrer subset likewise.
        prop_assert!(collector <= taxable);
        prop_assert!(referrer <= taxable);
    }

    #[test]
    fn invariants_non_referred(ops in prop::collection::vec(op_strategy(), 1..30)) {
        let (collector, taxable, referrer) = run(&ops, false);
        prop_assert!(collector <= taxable);
        prop_assert_eq!(referrer, 0);
    }
}

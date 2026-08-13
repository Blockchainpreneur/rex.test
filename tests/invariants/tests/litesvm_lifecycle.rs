//! M1 litesvm suite — happy paths against the compiled programs
//! (target/deploy/*.so — orchestrator runs `anchor build` first).
//! Covers: init → deposit → subscribe → execute_copy buy/sell with on-chain
//! fee re-derivation → referral accrual + claim → A5 pause semantics →
//! A12 withdraw shrink → unsubscribe forfeits → §2.4 REX convert + unwind.
#![cfg(feature = "devnet")]

use invariants::env::{copy_buy, copy_sell, send_tx, Env};
use invariants::{amm_out, ix, pda, test_amm_id, LAMPORTS_PER_SOL as SOL, MIN_RESERVE};
use solana_sdk::signature::Signer;

const DUST: u64 = 1_000; // floor dust bound (lamports) for basis bookkeeping

#[test]
fn referred_lifecycle_end_to_end() {
    let mut env = Env::new();
    let referrer_pk = env.referrer.pubkey();
    let mint = env.mint;
    let user = env.new_user(Some(referrer_pk), 5);
    let upk = user.pubkey();
    let vault_pda = pda::vault(&upk);

    // Subscribe 2 SOL to strategy 1.
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, 2 * SOL)], &[&user]).unwrap();
    let v = env.vault_state(&upk);
    assert_eq!(v.alloc_total, 2 * SOL);
    assert_eq!(v.referrer, Some(referrer_pk));
    let s = env.sub_state(&upk, 1);
    assert!(s.active && !s.exit_requested);
    assert_eq!(s.allocation, 2 * SOL);

    // BUY 0.4 SOL — no fee, deployed/daily aggregates move.
    let lam_pre = env.lamports(&vault_pda);
    copy_buy(&mut env, &upk, 1, 4 * SOL / 10).unwrap();
    let pos = env.position_state(&upk, 1, &mint);
    assert!(pos.qty > 0);
    let s = env.sub_state(&upk, 1);
    assert_eq!(s.deployed, 4 * SOL / 10);
    assert_eq!(s.loss_carry, 0);
    let v = env.vault_state(&upk);
    assert_eq!(v.deployed_total, 4 * SOL / 10);
    assert_eq!(v.daily_used, 4 * SOL / 10);
    assert_eq!(env.lamports(&vault_pda), lam_pre - 4 * SOL / 10);

    // Price pump: ops market-buys 3 SOL on the same pool.
    let ops_pk = env.ops.pubkey();
    env.send(&[ix::amm_swap(&ops_pk, &mint, true, 3 * SOL, 0)], &[])
        .unwrap();

    // SELL all — profit; fees re-derived on-chain must match the pure module.
    let qty = pos.qty;
    let collector_pk = env.collector.pubkey();
    let collector_pre = env.lamports(&collector_pk);
    let vault_pre = env.lamports(&vault_pda);
    let (res, out) = copy_sell(&mut env, &upk, 1, qty, 0);
    res.unwrap();
    assert!(out.realized > 0, "pump should make this sell profitable");
    assert!(out.to_collector > 0 && out.to_referrer > 0);
    // I1 at the lamport level: gross split exactly three ways.
    assert_eq!(env.lamports(&collector_pk), collector_pre + out.to_collector);
    assert_eq!(
        env.lamports(&vault_pda),
        vault_pre + out.user_credit,
        "vault keeps exactly gross − fees"
    );
    let ref_pda = pda::referral(&referrer_pk);
    let r = invariants::decode::referral(&env.data(&ref_pda));
    assert_eq!(r.referrer, referrer_pk);
    assert_eq!(r.accrued, out.to_referrer);
    assert_eq!(r.lifetime_accrued, out.to_referrer);
    assert_eq!(r.claimed, 0);
    assert!(env.lamports(&ref_pda) >= out.to_referrer, "claimable lamports on the PDA");
    let pos = env.position_state(&upk, 1, &mint);
    assert_eq!(pos.qty, 0);
    assert_eq!(pos.wac, 0);
    let s = env.sub_state(&upk, 1);
    assert_eq!(s.loss_carry, out.loss_carry_after);
    assert!(s.deployed <= DUST, "deployed basis released (dust ≤ floor loss)");

    // CLAIM — accrued → referrer wallet, PDA + rent persist (A10).
    let referrer_wallet_pre = env.lamports(&referrer_pk);
    send_tx(&mut env.svm, &[ix::claim_referral(&referrer_pk)], &[&env.referrer]).unwrap();
    let got = env.lamports(&referrer_pk) + 10_000 - referrer_wallet_pre; // tx fee tolerance
    assert!(got >= out.to_referrer, "claim delivered accrued (mod tx fee)");
    let r = invariants::decode::referral(&env.data(&ref_pda));
    assert_eq!(r.accrued, 0);
    assert_eq!(r.claimed, out.to_referrer);
    assert!(env.lamports(&ref_pda) > 0, "rent stays on the PDA");

    // A5 — vault pause blocks buys only; sells keep mirroring.
    send_tx(&mut env.svm, &[ix::pause_vault(&upk, true)], &[&user]).unwrap();
    invariants::env::expect_err(copy_buy(&mut env, &upk, 1, SOL / 10), "VaultPaused");
    send_tx(&mut env.svm, &[ix::pause_vault(&upk, false)], &[&user]).unwrap();
    copy_buy(&mut env, &upk, 1, 3 * SOL / 10).unwrap();
    send_tx(&mut env.svm, &[ix::pause_vault(&upk, true)], &[&user]).unwrap();
    let qty = env.position_state(&upk, 1, &mint).qty;
    let (res, _) = copy_sell(&mut env, &upk, 1, qty, 0);
    res.unwrap(); // sell landed under vault pause
    send_tx(&mut env.svm, &[ix::pause_vault(&upk, false)], &[&user]).unwrap();

    // A12 — withdraw beyond free shrinks allocations pro-rata (floor deployed).
    let v = env.vault_state(&upk);
    let lam = env.lamports(&vault_pda);
    let earmark = v.alloc_total - v.deployed_total;
    let free = lam - MIN_RESERVE - earmark;
    let amount = free + SOL / 2; // forces a 0.5 SOL shrink
    let alloc_pre = env.sub_state(&upk, 1).allocation;
    let alloc_total_pre = v.alloc_total;
    send_tx(&mut env.svm, &[ix::withdraw(&upk, amount, &[1])], &[&user]).unwrap();
    assert_eq!(env.lamports(&vault_pda), lam - amount);
    assert_eq!(env.sub_state(&upk, 1).allocation, alloc_pre - SOL / 2);
    assert_eq!(env.vault_state(&upk).alloc_total, alloc_total_pre - SOL / 2);

    // Unsubscribe — deactivates, flags exit, forfeits loss carry, floors alloc.
    send_tx(&mut env.svm, &[ix::unsubscribe(&upk, 1)], &[&user]).unwrap();
    let s = env.sub_state(&upk, 1);
    assert!(!s.active && s.exit_requested);
    assert_eq!(s.loss_carry, 0, "loss carry forfeited");
    assert_eq!(s.allocation, s.deployed, "allocation floored to deployed");
}

#[test]
fn rex_conversion_and_unwind() {
    let mut env = Env::new();
    let rex = env.rex_mint;
    let user = env.new_user(None, 5);
    let upk = user.pubkey();
    let vault_pda = pda::vault(&upk);

    // Executor converts 0.2 SOL of free balance → REX (no fee, I6-clean).
    let pool = env.pool_state(&rex);
    let expected = amm_out(pool.token_reserve, SOL / 5, pool.sol_reserve);
    let pre = env.lamports(&vault_pda);
    let ex_pk = env.executor.pubkey();
    let ixn = ix::convert_excess_to_rex(&ex_pk, &upk, &rex, &test_amm_id(), SOL / 5, expected);
    send_tx(&mut env.svm, &[ixn], &[&env.executor]).unwrap();
    assert_eq!(env.token_balance(&vault_pda, &rex), expected);
    assert_eq!(env.lamports(&vault_pda), pre - SOL / 5);
    let v = env.vault_state(&upk);
    assert_eq!(v.deployed_total, 0, "REX excluded from strategy accounting");
    assert_eq!(v.alloc_total, 0);

    // Owner unwind: REX → SOL back into the vault (no fee), then withdraw in
    // the SAME transaction — the S6 single-signature composition.
    let pool = env.pool_state(&rex);
    let gross = amm_out(pool.sol_reserve, expected, pool.token_reserve);
    let ixs = [
        ix::owner_swap_rex_to_sol(&upk, &rex, &test_amm_id(), expected, gross),
        ix::withdraw(&upk, gross, &[]),
    ];
    let owner_pre = env.lamports(&upk);
    send_tx(&mut env.svm, &ixs, &[&user]).unwrap();
    assert_eq!(env.token_balance(&vault_pda, &rex), 0);
    assert_eq!(env.lamports(&vault_pda), pre - SOL / 5, "vault net of unwind+withdraw");
    assert!(env.lamports(&upk) + 10_000 - owner_pre >= gross, "owner received gross (mod fee)");
}

#[test]
fn withdraw_in_rex() {
    let mut env = Env::new();
    let rex = env.rex_mint;
    let user = env.new_user(None, 5);
    let upk = user.pubkey();
    let vault_pda = pda::vault(&upk);

    // Seed converted REX: executor converts 0.2 SOL of free balance.
    let pool = env.pool_state(&rex);
    let converted = amm_out(pool.token_reserve, SOL / 5, pool.sol_reserve);
    let ex_pk = env.executor.pubkey();
    let ixn = ix::convert_excess_to_rex(&ex_pk, &upk, &rex, &test_amm_id(), SOL / 5, converted);
    send_tx(&mut env.svm, &[ixn], &[&env.executor]).unwrap();
    assert_eq!(env.token_balance(&vault_pda, &rex), converted);

    // withdraw_rex — vault REX lands in the OWNER's ATA (init_if_needed).
    let half = converted / 2;
    send_tx(&mut env.svm, &[ix::withdraw_rex(&upk, &rex, half)], &[&user]).unwrap();
    assert_eq!(env.token_balance(&upk, &rex), half);
    assert_eq!(env.token_balance(&vault_pda, &rex), converted - half);

    // withdraw_as_rex — free SOL swaps to REX and is delivered same-ix.
    let pool = env.pool_state(&rex);
    let expected = amm_out(pool.token_reserve, SOL / 10, pool.sol_reserve);
    let vault_pre = env.lamports(&vault_pda);
    send_tx(
        &mut env.svm,
        &[ix::withdraw_as_rex(&upk, &rex, &test_amm_id(), SOL / 10, expected)],
        &[&user],
    )
    .unwrap();
    assert_eq!(env.lamports(&vault_pda), vault_pre - SOL / 10);
    assert_eq!(env.token_balance(&upk, &rex), half + expected);
    // Nothing stranded in the vault ATA by the delivery leg.
    assert_eq!(env.token_balance(&vault_pda, &rex), converted - half);

    // Composition — both legs in ONE owner-signed tx (the product's default
    // "withdraw everything in $REX" path).
    let rest = converted - half;
    let pool = env.pool_state(&rex);
    let swap_out = amm_out(pool.token_reserve, SOL / 10, pool.sol_reserve);
    send_tx(
        &mut env.svm,
        &[
            ix::withdraw_rex(&upk, &rex, rest),
            ix::withdraw_as_rex(&upk, &rex, &test_amm_id(), SOL / 10, swap_out),
        ],
        &[&user],
    )
    .unwrap();
    assert_eq!(env.token_balance(&vault_pda, &rex), 0);
    assert_eq!(env.token_balance(&upk, &rex), half + expected + rest + swap_out);

    // Free-balance guard: draining below min_reserve + earmark must fail.
    let lam = env.lamports(&vault_pda);
    invariants::env::expect_err(
        send_tx(
            &mut env.svm,
            &[ix::withdraw_as_rex(&upk, &rex, &test_amm_id(), lam - MIN_RESERVE + SOL / 100, 0)],
            &[&user],
        ),
        "ConversionBreaksReserve",
    );

    // Owner-only, forever: another signer cannot move vault REX.
    let mallory = env.new_user(None, 1);
    let mpk = mallory.pubkey();
    let mut stolen = ix::withdraw_rex(&upk, &rex, 1);
    stolen.accounts[0] = solana_sdk::instruction::AccountMeta::new(mpk, true);
    stolen.accounts[5] =
        solana_sdk::instruction::AccountMeta::new(pda::ata(&mpk, &rex), false);
    invariants::env::expect_err(
        send_tx(&mut env.svm, &[stolen], &[&mallory]),
        "ConstraintSeeds",
    );

    // Same guard on the swap-based path.
    let mut stolen2 = ix::withdraw_as_rex(&upk, &rex, &test_amm_id(), 1_000_000, 0);
    stolen2.accounts[0] = solana_sdk::instruction::AccountMeta::new(mpk, true);
    stolen2.accounts[5] =
        solana_sdk::instruction::AccountMeta::new(pda::ata(&mpk, &rex), false);
    invariants::env::expect_err(
        send_tx(&mut env.svm, &[stolen2], &[&mallory]),
        "ConstraintSeeds",
    );

    // Withdraw-forever: a vault pause never blocks owner REX withdrawals.
    let mut env2 = Env::new();
    let rex2 = env2.rex_mint;
    let user2 = env2.new_user(None, 3);
    let u2 = user2.pubkey();
    let pool = env2.pool_state(&rex2);
    let conv = amm_out(pool.token_reserve, SOL / 10, pool.sol_reserve);
    let ex2 = env2.executor.pubkey();
    let cvt = ix::convert_excess_to_rex(&ex2, &u2, &rex2, &test_amm_id(), SOL / 10, conv);
    send_tx(&mut env2.svm, &[cvt], &[&env2.executor]).unwrap();
    send_tx(&mut env2.svm, &[ix::pause_vault(&u2, true)], &[&user2]).unwrap();
    send_tx(&mut env2.svm, &[ix::withdraw_rex(&u2, &rex2, conv)], &[&user2]).unwrap();
    let pool = env2.pool_state(&rex2);
    let out2 = amm_out(pool.token_reserve, SOL / 20, pool.sol_reserve);
    send_tx(
        &mut env2.svm,
        &[ix::withdraw_as_rex(&u2, &rex2, &test_amm_id(), SOL / 20, out2)],
        &[&user2],
    )
    .unwrap();
    assert_eq!(env2.token_balance(&u2, &rex2), conv + out2, "paused vault still pays out");
}

#[test]
fn resubscribe_after_unsubscribe() {
    let mut env = Env::new();
    let user = env.new_user(None, 3);
    let upk = user.pubkey();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL)], &[&user]).unwrap();
    send_tx(&mut env.svm, &[ix::unsubscribe(&upk, 1)], &[&user]).unwrap();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL / 2)], &[&user]).unwrap();
    let s = env.sub_state(&upk, 1);
    assert!(s.active && !s.exit_requested);
    assert_eq!(s.allocation, SOL / 2);
    assert_eq!(env.vault_state(&upk).alloc_total, SOL / 2);

    // set_allocation moves the aggregate exactly.
    send_tx(&mut env.svm, &[ix::set_allocation(&upk, 1, SOL)], &[&user]).unwrap();
    assert_eq!(env.sub_state(&upk, 1).allocation, SOL);
    assert_eq!(env.vault_state(&upk).alloc_total, SOL);
}

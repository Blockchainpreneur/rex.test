//! M1 negative + red-team suite (§10.5 M1 gate): every path that could move
//! SOL without the owner key must fail; every guard must fire; each negative
//! is paired with a nearby positive control where useful.
#![cfg(feature = "devnet")]

use invariants::env::{copy_buy, copy_sell, expect_err, send_tx, Env};
use invariants::{ix, pda, rexfun_id, LAMPORTS_PER_SOL as SOL};
use solana_sdk::instruction::{AccountMeta, Instruction};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};
use solana_sdk::system_program;

/// Raw withdraw ix against a VICTIM's vault with an arbitrary signer — the
/// red-team shape: "move SOL out without the owner key".
fn forged_withdraw(signer: &Pubkey, victim_vault: &Pubkey, lamports: u64) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(*victim_vault, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
        data: ix::Data::new("withdraw").u64(lamports).done(),
    }
}

#[test]
fn i5_red_team_no_path_moves_sol_without_owner_key() {
    let mut env = Env::new();
    let victim = env.new_user(None, 3);
    let vault_pda = pda::vault(&victim.pubkey());
    let vault_pre = env.lamports(&vault_pda);

    // 1. Random attacker forges withdraw against the victim vault.
    let attacker = Keypair::new();
    env.svm.airdrop(&attacker.pubkey(), SOL).unwrap();
    assert!(send_tx(&mut env.svm, &[forged_withdraw(&attacker.pubkey(), &vault_pda, SOL)], &[&attacker]).is_err());

    // 2. The REGISTERED EXECUTOR forges withdraw — must fail identically.
    let ex_pk = env.executor.pubkey();
    let forged = forged_withdraw(&ex_pk, &vault_pda, SOL);
    assert!(send_tx(&mut env.svm, &[forged], &[&env.executor]).is_err());

    // 3. The ADMIN forges withdraw — must fail identically.
    let ops_pk = env.ops.pubkey();
    let forged = forged_withdraw(&ops_pk, &vault_pda, SOL);
    assert!(env.send(&[forged], &[]).is_err());

    // 4. Executor tries execute_copy through a NON-whitelisted "AMM"
    //    (the token program) — rejected before any CPI.
    send_tx(&mut env.svm, &[ix::subscribe(&victim.pubkey(), 1, SOL)], &[&victim]).unwrap();
    let mut evil = ix::execute_copy(
        &ex_pk,
        &victim.pubkey(),
        &env.collector.pubkey(),
        None,
        &env.mint,
        &ix::CopyArgs {
            sid: 1,
            side: 0,
            amount_in: SOL / 10,
            min_out: 0,
            expected_collector_fee: 0,
            expected_referrer_fee: 0,
            cpi_data: vec![],
        },
    );
    evil.accounts[10] = AccountMeta::new_readonly(spl_token::id(), false); // amm_program slot
    expect_err(send_tx(&mut env.svm, &[evil], &[&env.executor]), "AmmNotWhitelisted");

    // 5. Executor inflates the fee args to drain via the collector — the
    //    on-chain re-derivation must reject.
    copy_buy(&mut env, &victim.pubkey(), 1, 3 * SOL / 10).unwrap();
    env.send(&[ix::amm_swap(&ops_pk, &env.mint.clone(), true, 2 * SOL, 0)], &[]).unwrap(); // pump → profit
    let qty = env.position_state(&victim.pubkey(), 1, &env.mint).qty;
    let (res, _) = copy_sell(&mut env, &victim.pubkey(), 1, qty, 1); // +1 lamport lie
    expect_err(res, "FeeMismatch");
    // Honest args land (positive control).
    let (res, out) = copy_sell(&mut env, &victim.pubkey(), 1, qty, 0);
    res.unwrap();
    assert!(out.to_collector > 0);

    // Vault only ever lost lamports to buys/fees per I5 — never to a forger.
    assert!(env.lamports(&vault_pda) > vault_pre - SOL, "sanity");
}

#[test]
fn i7_referrer_immutable_and_never_owner() {
    let mut env = Env::new();
    // referrer == owner rejected at init.
    let user = Keypair::new();
    env.svm.airdrop(&user.pubkey(), 5 * SOL).unwrap();
    let upk = user.pubkey();
    expect_err(
        send_tx(&mut env.svm, &[ix::init_vault(&upk, Some(&upk))], &[&user]),
        "ReferrerIsOwner",
    );
    // Proper init, then re-init (the only conceivable referrer mutation) fails.
    let referrer_pk = env.referrer.pubkey();
    send_tx(&mut env.svm, &[ix::init_vault(&upk, Some(&referrer_pk))], &[&user]).unwrap();
    let other = Keypair::new().pubkey();
    assert!(
        send_tx(&mut env.svm, &[ix::init_vault(&upk, Some(&other))], &[&user]).is_err(),
        "I7: vault re-init must be impossible"
    );
    assert_eq!(env.vault_state(&upk).referrer, Some(referrer_pk));
}

#[test]
fn withdraw_reserve_and_shrink_guards() {
    let mut env = Env::new();
    let user = env.new_user(None, 1);
    let upk = user.pubkey();
    let vault_pda = pda::vault(&upk);

    // Draining to zero breaches min_reserve.
    let all = env.lamports(&vault_pda);
    expect_err(send_tx(&mut env.svm, &[ix::withdraw(&upk, all, &[])], &[&user]), "ReserveBreached");

    // Earmarked allocation cannot be withdrawn without passing the subs.
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL / 2)], &[&user]).unwrap();
    expect_err(
        send_tx(&mut env.svm, &[ix::withdraw(&upk, 6 * SOL / 10, &[])], &[&user]),
        "ShrinkImpossible",
    );
    // Same amount WITH the subscription passed succeeds (positive control).
    send_tx(&mut env.svm, &[ix::withdraw(&upk, 6 * SOL / 10, &[1])], &[&user]).unwrap();
}

#[test]
fn subscribe_gates() {
    let mut env = Env::new();
    let user = env.new_user(None, 1);
    let upk = user.pubkey();
    // §min v2 (no funding minimum): floor is now 0.001 SOL — probe below it.
    expect_err(
        send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, 100_000)], &[&user]),
        "AllocationTooSmall",
    );
    expect_err(
        send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, 2 * SOL)], &[&user]),
        "AllocationExceedsFree",
    );
}

#[test]
fn only_registered_executors_copy() {
    let mut env = Env::new();
    let user = env.new_user(None, 2);
    let upk = user.pubkey();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL)], &[&user]).unwrap();
    let mallory = Keypair::new();
    env.svm.airdrop(&mallory.pubkey(), SOL).unwrap();
    let ixn = ix::execute_copy(
        &mallory.pubkey(),
        &upk,
        &env.collector.pubkey(),
        None,
        &env.mint,
        &ix::CopyArgs {
            sid: 1,
            side: 0,
            amount_in: SOL / 10,
            min_out: 0,
            expected_collector_fee: 0,
            expected_referrer_fee: 0,
            cpi_data: ix::swap_cpi_data(true, SOL / 10, 0),
        },
    );
    expect_err(send_tx(&mut env.svm, &[ixn], &[&mallory]), "ExecutorNotRegistered");
}

#[test]
fn buy_caps_allocation_and_daily() {
    let mut env = Env::new();
    let user = env.new_user(None, 3);
    let upk = user.pubkey();
    // Allocation cap.
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, 3 * SOL / 10)], &[&user]).unwrap();
    expect_err(copy_buy(&mut env, &upk, 1, 4 * SOL / 10), "AllocationExceeded");

    // Daily cap: effective = 3 × alloc_total = 0.9 SOL. Cycle buy→sell-all
    // (sells free the allocation but daily_used only grows).
    for _ in 0..3 {
        copy_buy(&mut env, &upk, 1, 29 * SOL / 100).unwrap();
        let qty = env.position_state(&upk, 1, &env.mint).qty;
        let (res, _) = copy_sell(&mut env, &upk, 1, qty, 0);
        res.unwrap();
    }
    assert_eq!(env.vault_state(&upk).daily_used, 87 * SOL / 100);
    expect_err(copy_buy(&mut env, &upk, 1, 5 * SOL / 100), "DailyCapExceeded");
}

#[test]
fn config_pause_halts_everything_buys_and_sells() {
    let mut env = Env::new();
    let user = env.new_user(None, 2);
    let upk = user.pubkey();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL)], &[&user]).unwrap();
    copy_buy(&mut env, &upk, 1, 2 * SOL / 10).unwrap();
    let ops_pk = env.ops.pubkey();
    env.send(&[ix::set_paused(&ops_pk, true)], &[]).unwrap();
    let qty = env.position_state(&upk, 1, &env.mint).qty;
    expect_err(copy_buy(&mut env, &upk, 1, SOL / 10), "ConfigPaused");
    let (res, _) = copy_sell(&mut env, &upk, 1, qty, 0);
    expect_err(res, "ConfigPaused"); // the ONLY pause that halts sells (A5)
    env.send(&[ix::set_paused(&ops_pk, false)], &[]).unwrap();
    let (res, _) = copy_sell(&mut env, &upk, 1, qty, 0);
    res.unwrap();
}

#[test]
fn i6_conversion_cannot_touch_earmarked_funds() {
    let mut env = Env::new();
    let rex = env.rex_mint;
    let user = env.new_user(None, 1);
    let upk = user.pubkey();
    // Earmark most of the free balance.
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, 9 * SOL / 10)], &[&user]).unwrap();
    let ex_pk = env.executor.pubkey();
    let ixn = ix::convert_excess_to_rex(&ex_pk, &upk, &rex, &invariants::test_amm_id(), SOL / 10, 0);
    expect_err(send_tx(&mut env.svm, &[ixn], &[&env.executor]), "ConversionBreaksReserve");
}

#[test]
fn claim_guards() {
    let mut env = Env::new();
    let referrer_pk = env.referrer.pubkey();
    let user = env.new_user(Some(referrer_pk), 3);
    let upk = user.pubkey();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL)], &[&user]).unwrap();
    copy_buy(&mut env, &upk, 1, 3 * SOL / 10).unwrap();
    let ops_pk = env.ops.pubkey();
    env.send(&[ix::amm_swap(&ops_pk, &env.mint.clone(), true, 2 * SOL, 0)], &[]).unwrap();
    let qty = env.position_state(&upk, 1, &env.mint).qty;
    let (res, out) = copy_sell(&mut env, &upk, 1, qty, 0);
    res.unwrap();
    assert!(out.to_referrer > 0);

    // Mallory cannot claim someone else's referral PDA: her ix derives HER
    // ["ref", mallory] PDA (uninitialized) — and a forged ix pointing at the
    // victim's PDA fails the seeds/has_one constraints.
    let mallory = Keypair::new();
    env.svm.airdrop(&mallory.pubkey(), SOL).unwrap();
    assert!(send_tx(&mut env.svm, &[ix::claim_referral(&mallory.pubkey())], &[&mallory]).is_err());
    let forged = Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            AccountMeta::new(mallory.pubkey(), true),
            AccountMeta::new(pda::referral(&referrer_pk), false),
        ],
        data: ix::Data::new("claim_referral").done(),
    };
    assert!(send_tx(&mut env.svm, &[forged], &[&mallory]).is_err());

    // Real claim works once, then NothingToClaim.
    send_tx(&mut env.svm, &[ix::claim_referral(&referrer_pk)], &[&env.referrer]).unwrap();
    expect_err(
        send_tx(&mut env.svm, &[ix::claim_referral(&referrer_pk)], &[&env.referrer]),
        "NothingToClaim",
    );
}

#[test]
fn admin_gates() {
    let mut env = Env::new();
    let mallory = Keypair::new();
    env.svm.airdrop(&mallory.pubkey(), SOL).unwrap();
    let mpk = mallory.pubkey();
    // Non-admin cannot pause, register strategies, or register executors.
    assert!(send_tx(&mut env.svm, &[ix::set_paused(&mpk, true)], &[&mallory]).is_err());
    assert!(send_tx(
        &mut env.svm,
        &[ix::register_strategy(&mpk, 9, &mpk, "Evil", 2, SOL)],
        &[&mallory]
    )
    .is_err());
    assert!(send_tx(&mut env.svm, &[ix::register_executor(&mpk, &mpk)], &[&mallory]).is_err());

    // Executor rotation needs zero user signatures and takes effect at once.
    let ops_pk = env.ops.pubkey();
    let ex_pk = env.executor.pubkey();
    env.send(&[ix::revoke_executor(&ops_pk, &ex_pk)], &[]).unwrap();
    let user = env.new_user(None, 2);
    let upk = user.pubkey();
    send_tx(&mut env.svm, &[ix::subscribe(&upk, 1, SOL)], &[&user]).unwrap();
    expect_err(copy_buy(&mut env, &upk, 1, SOL / 10), "ExecutorNotRegistered");
    env.send(&[ix::register_executor(&ops_pk, &ex_pk)], &[]).unwrap();
    copy_buy(&mut env, &upk, 1, SOL / 10).unwrap();
}

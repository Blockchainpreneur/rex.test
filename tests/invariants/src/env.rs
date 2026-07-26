//! litesvm environment builder for the M1 program suite.
//! Loads the compiled programs from ../../target/deploy/ (run `anchor build`
//! first — agents never build; the orchestrator does, INTERFACES §9).

use crate::{decode, ix, pda, rexfun_id, test_amm_id, LAMPORTS_PER_SOL};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_sdk::instruction::Instruction;
use solana_sdk::program_pack::Pack;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};
use solana_sdk::system_instruction;
use solana_sdk::transaction::Transaction;

pub const REXFUN_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/rexfun_vault.so");
pub const TEST_AMM_SO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/test_amm.so");

pub type TxResult = Result<TransactionMetadata, Box<FailedTransactionMetadata>>;

pub struct Env {
    pub svm: LiteSVM,
    pub ops: Keypair,       // admin + funder
    pub collector: Keypair, // fee_collector (system wallet)
    pub executor: Keypair,
    pub referrer: Keypair,
    pub mint: Pubkey,     // SYN1 synth token
    pub rex_mint: Pubkey, // REXdev
}

impl Env {
    /// Boot: programs + init_config + strategy 1 + executor + SYN1 pool
    /// (10 SOL / 1e12 tokens) + REXdev pool (10 SOL / 1e12 tokens).
    pub fn new() -> Env {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(rexfun_id(), REXFUN_SO)
            .expect("run `anchor build` first: rexfun_vault.so missing");
        svm.add_program_from_file(test_amm_id(), TEST_AMM_SO)
            .expect("run `anchor build` first: test_amm.so missing");

        let ops = Keypair::new();
        let collector = Keypair::new();
        let executor = Keypair::new();
        let referrer = Keypair::new();
        for k in [&ops, &collector, &executor, &referrer] {
            svm.airdrop(&k.pubkey(), 1_000 * LAMPORTS_PER_SOL).unwrap();
        }

        let mint = create_mint(&mut svm, &ops);
        let rex_mint = create_mint(&mut svm, &ops);

        let mut env = Env { svm, ops, collector, executor, referrer, mint, rex_mint };

        // Config + strategy + executor.
        let ops_pk = env.ops.pubkey();
        let leader = Keypair::new().pubkey();
        env.send(
            &[
                ix::init_config(&ops_pk, &ops_pk, &env.collector.pubkey(), &env.rex_mint),
                ix::register_strategy(&ops_pk, 1, &leader, "Momentum", 0, 10_000 * LAMPORTS_PER_SOL),
                ix::register_executor(&ops_pk, &env.executor.pubkey()),
            ],
            &[],
        )
        .expect("bootstrap config");

        // Pools.
        let m = env.mint;
        let r = env.rex_mint;
        env.build_pool(m, 10 * LAMPORTS_PER_SOL, 1_000_000_000_000);
        env.build_pool(r, 10 * LAMPORTS_PER_SOL, 1_000_000_000_000);
        env
    }

    fn build_pool(&mut self, mint: Pubkey, sol: u64, tokens: u64) {
        let ops_pk = self.ops.pubkey();
        create_ata(&mut self.svm, &self.ops, &ops_pk, &mint);
        mint_to(&mut self.svm, &self.ops, &mint, &pda::ata(&ops_pk, &mint), tokens * 2);
        self.send(&[ix::init_pool(&ops_pk, &mint, sol, tokens)], &[])
            .expect("init_pool");
    }

    /// Send ixs signed by ops (admin/funder). For other signers use the free
    /// fn `send_tx(&mut env.svm, ixs, signers)` — field-level split borrows
    /// let you pass `&env.referrer` etc. alongside `&mut env.svm`.
    pub fn send(&mut self, ixs: &[Instruction], extra_signers: &[&Keypair]) -> TxResult {
        let mut all: Vec<&Keypair> = vec![&self.ops];
        all.extend_from_slice(extra_signers);
        self.svm.expire_blockhash();
        let payer = all[0].pubkey();
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer), &all, self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map_err(Box::new)
    }

    pub fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn data(&self, k: &Pubkey) -> Vec<u8> {
        self.svm.get_account(k).expect("account missing").data
    }

    pub fn vault_state(&self, owner: &Pubkey) -> decode::Vault {
        decode::vault(&self.data(&pda::vault(owner)))
    }

    pub fn sub_state(&self, owner: &Pubkey, sid: u16) -> decode::Subscription {
        decode::subscription(&self.data(&pda::subscription(&pda::vault(owner), sid)))
    }

    pub fn position_state(&self, owner: &Pubkey, sid: u16, mint: &Pubkey) -> decode::Position {
        let sub = pda::subscription(&pda::vault(owner), sid);
        decode::position(&self.data(&pda::position(&sub, mint)))
    }

    pub fn pool_state(&self, mint: &Pubkey) -> decode::Pool {
        decode::pool(&self.data(&pda::pool(mint)))
    }

    pub fn token_balance(&self, owner: &Pubkey, mint: &Pubkey) -> u64 {
        self.svm
            .get_account(&pda::ata(owner, mint))
            .map(|a| decode::token_amount(&a.data))
            .unwrap_or(0)
    }

    /// New funded user with an initialized (optionally referred) vault + deposit.
    pub fn new_user(&mut self, referrer: Option<Pubkey>, deposit_sol: u64) -> Keypair {
        let user = Keypair::new();
        self.svm.airdrop(&user.pubkey(), 100 * LAMPORTS_PER_SOL).unwrap();
        let upk = user.pubkey();
        self.send(
            &[
                ix::init_vault(&upk, referrer.as_ref()),
                ix::deposit(&upk, &upk, deposit_sol * LAMPORTS_PER_SOL),
            ],
            &[&user],
        )
        .expect("init_vault + deposit");
        user
    }
}

impl Default for Env {
    fn default() -> Self {
        Self::new()
    }
}

/// Free-standing sender: lets callers split-borrow Env fields
/// (`send_tx(&mut env.svm, &ixs, &[&env.referrer])`).
pub fn send_tx(svm: &mut LiteSVM, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
    assert!(!signers.is_empty(), "send_tx needs at least one signer (fee payer)");
    svm.expire_blockhash();
    let payer = signers[0].pubkey();
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer), signers, svm.latest_blockhash());
    svm.send_transaction(tx).map_err(Box::new)
}

// ── copy-trade helpers (engine-in-miniature: derive args from chain state) ───

/// Executor buy via execute_copy on the SYN1 pool. min_out = exact AMM quote,
/// fees = 0 (buys never fee).
pub fn copy_buy(env: &mut Env, owner: &Pubkey, sid: u16, lamports: u64) -> TxResult {
    let mint = env.mint;
    let pool = env.pool_state(&mint);
    let out = crate::amm_out(pool.token_reserve, lamports, pool.sol_reserve);
    let ixn = ix::execute_copy(
        &env.executor.pubkey(),
        owner,
        &env.collector.pubkey(),
        None,
        &mint,
        &ix::CopyArgs {
            sid,
            side: 0,
            amount_in: lamports,
            min_out: out,
            expected_collector_fee: 0,
            expected_referrer_fee: 0,
            cpi_data: ix::swap_cpi_data(true, lamports, out),
        },
    );
    let (svm, executor) = (&mut env.svm, &env.executor);
    send_tx(svm, &[ixn], &[executor])
}

/// Expected outcome of selling `qty` right now, per the pure fee module.
pub fn expected_sell(env: &Env, owner: &Pubkey, sid: u16, qty: u64) -> rexfun_vault::fee::SellOutcome {
    let mint = env.mint;
    let pool = env.pool_state(&mint);
    let pos = env.position_state(owner, sid, &mint);
    let sub = env.sub_state(owner, sid);
    let vault = env.vault_state(owner);
    let gross = crate::amm_out(pool.sol_reserve, qty, pool.token_reserve);
    rexfun_vault::fee::apply_sell(
        rexfun_vault::fee::PositionState { qty: pos.qty, wac: pos.wac },
        qty,
        gross,
        sub.loss_carry,
        vault.referrer.is_some(),
    )
    .expect("fee math")
}

/// Executor sell via execute_copy with on-chain-derived expected fees.
/// `fee_delta` lets negative tests submit deliberately wrong fee args.
pub fn copy_sell(
    env: &mut Env,
    owner: &Pubkey,
    sid: u16,
    qty: u64,
    fee_delta: i64,
) -> (TxResult, rexfun_vault::fee::SellOutcome) {
    let mint = env.mint;
    let out = expected_sell(env, owner, sid, qty);
    let vault = env.vault_state(owner);
    let referral = vault.referrer.map(|r| pda::referral(&r));
    let gross = (out.user_credit + out.to_collector + out.to_referrer) as u64;
    let expected_collector = (out.to_collector as i64 + fee_delta).max(0) as u64;
    let ixn = ix::execute_copy(
        &env.executor.pubkey(),
        owner,
        &env.collector.pubkey(),
        referral.as_ref(),
        &mint,
        &ix::CopyArgs {
            sid,
            side: 1,
            amount_in: qty,
            min_out: gross,
            expected_collector_fee: expected_collector,
            expected_referrer_fee: out.to_referrer,
            cpi_data: ix::swap_cpi_data(false, qty, gross),
        },
    );
    let (svm, executor) = (&mut env.svm, &env.executor);
    (send_tx(svm, &[ixn], &[executor]), out)
}

/// Assert a failed tx surfaced the given Anchor error name in its logs.
pub fn expect_err(res: TxResult, name: &str) {
    match res {
        Ok(meta) => panic!("expected failure `{name}`, tx succeeded: {:?}", meta.logs),
        Err(f) => {
            let logs = f.meta.logs.join("\n");
            assert!(
                logs.contains(name),
                "expected `{name}` in logs, got:\n{logs}\nerr: {:?}",
                f.err
            );
        }
    }
}

// ── SPL helpers ──────────────────────────────────────────────────────────────

pub fn create_mint(svm: &mut LiteSVM, payer: &Keypair) -> Pubkey {
    let mint = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(spl_token::state::Mint::LEN);
    let ixs = [
        system_instruction::create_account(
            &payer.pubkey(),
            &mint.pubkey(),
            rent,
            spl_token::state::Mint::LEN as u64,
            &spl_token::id(),
        ),
        spl_token::instruction::initialize_mint2(
            &spl_token::id(),
            &mint.pubkey(),
            &payer.pubkey(),
            None,
            9,
        )
        .unwrap(),
    ];
    svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(
        &ixs,
        Some(&payer.pubkey()),
        &[payer, &mint],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("create mint");
    mint.pubkey()
}

pub fn create_ata(svm: &mut LiteSVM, payer: &Keypair, owner: &Pubkey, mint: &Pubkey) {
    let ix = spl_associated_token_account::instruction::create_associated_token_account(
        &payer.pubkey(),
        owner,
        mint,
        &spl_token::id(),
    );
    svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&payer.pubkey()),
        &[payer],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("create ata");
}

pub fn mint_to(svm: &mut LiteSVM, authority: &Keypair, mint: &Pubkey, ata: &Pubkey, amount: u64) {
    let ix = spl_token::instruction::mint_to(
        &spl_token::id(),
        mint,
        ata,
        &authority.pubkey(),
        &[],
        amount,
    )
    .unwrap();
    svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&authority.pubkey()),
        &[authority],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx).expect("mint_to");
}

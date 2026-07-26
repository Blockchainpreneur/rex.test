//! litesvm environment builder for the M1 program suite.
//! Loads the compiled programs from ../../target/deploy/ (run `anchor build`
//! first — agents never build; the orchestrator does, INTERFACES §9).

use crate::{decode, ix, pda, rexfun_id, test_amm_id, LAMPORTS_PER_SOL};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_sdk::instruction::Instruction;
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

    /// Send ixs; fee payer = ops unless `signers` non-empty (then signers[0]).
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
        self.svm.expire_blockhash();
        let (payer, all): (Pubkey, Vec<&Keypair>) = if signers.is_empty() {
            (self.ops.pubkey(), vec![&self.ops])
        } else {
            (signers[0].pubkey(), signers.to_vec())
        };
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

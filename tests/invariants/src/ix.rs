//! Instruction builders. Account orders are CONTRACT:
//!   owner ixs    → services/api/src/anchorIx.ts
//!   admin ixs    → tools/synth/src/lib.ts
//!   execute_copy → INTERFACES §2 (remaining accounts = test_amm swap order)
//!   test_amm     → INTERFACES §3
//! A drift between these builders and the program is itself a test failure.

use crate::{ix_disc, pda, rexfun_id, test_amm_id};
use solana_sdk::instruction::{AccountMeta, Instruction};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::system_program;

fn w(k: Pubkey, s: bool) -> AccountMeta {
    AccountMeta::new(k, s)
}
fn r(k: Pubkey, s: bool) -> AccountMeta {
    AccountMeta::new_readonly(k, s)
}

pub struct Data(Vec<u8>);

impl Data {
    pub fn new(ix: &str) -> Self {
        Data(ix_disc(ix).to_vec())
    }
    pub fn u8(mut self, v: u8) -> Self {
        self.0.push(v);
        self
    }
    pub fn boolean(self, v: bool) -> Self {
        self.u8(u8::from(v))
    }
    pub fn u16(mut self, v: u16) -> Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    pub fn u64(mut self, v: u64) -> Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    pub fn pk(mut self, k: &Pubkey) -> Self {
        self.0.extend_from_slice(k.as_ref());
        self
    }
    pub fn opt_pk(self, k: Option<&Pubkey>) -> Self {
        match k {
            None => self.u8(0),
            Some(k) => self.u8(1).pk(k),
        }
    }
    pub fn bytes32(mut self, s: &str) -> Self {
        let mut b = [0u8; 32];
        let src = s.as_bytes();
        let n = src.len().min(32);
        b[..n].copy_from_slice(&src[..n]);
        self.0.extend_from_slice(&b);
        self
    }
    pub fn vec_u8(mut self, v: &[u8]) -> Self {
        self.0.extend_from_slice(&(v.len() as u32).to_le_bytes());
        self.0.extend_from_slice(v);
        self
    }
    pub fn done(self) -> Vec<u8> {
        self.0
    }
}

fn spl_token_id() -> Pubkey {
    spl_token::id()
}
fn spl_ata_id() -> Pubkey {
    spl_associated_token_account::id()
}

// ── rexfun_vault: admin (orders per tools/synth/src/lib.ts) ──────────────────

pub fn init_config(payer: &Pubkey, admin: &Pubkey, collector: &Pubkey, rex_mint: &Pubkey) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*payer, true), w(pda::config(), false), r(system_program::id(), false)],
        data: Data::new("init_config").pk(admin).pk(collector).pk(rex_mint).done(),
    }
}

pub fn register_strategy(
    admin: &Pubkey,
    id: u16,
    leader: &Pubkey,
    name: &str,
    risk_band: u8,
    max_aum: u64,
) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*admin, true),
            r(pda::config(), false),
            w(pda::strategy(id), false),
            r(system_program::id(), false),
        ],
        data: Data::new("register_strategy")
            .u16(id)
            .pk(leader)
            .bytes32(name)
            .u8(risk_band)
            .u64(max_aum)
            .done(),
    }
}

pub fn register_executor(admin: &Pubkey, executor: &Pubkey) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![r(*admin, true), w(pda::config(), false)],
        data: Data::new("register_executor").pk(executor).done(),
    }
}

pub fn revoke_executor(admin: &Pubkey, executor: &Pubkey) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![r(*admin, true), w(pda::config(), false)],
        data: Data::new("revoke_executor").pk(executor).done(),
    }
}

pub fn set_paused(admin: &Pubkey, paused: bool) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![r(*admin, true), w(pda::config(), false)],
        data: Data::new("set_paused").boolean(paused).done(),
    }
}

// ── rexfun_vault: owner (orders per services/api/src/anchorIx.ts) ────────────

pub fn init_vault(owner: &Pubkey, referrer: Option<&Pubkey>) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*owner, true), w(pda::vault(owner), false), r(system_program::id(), false)],
        data: Data::new("init_vault").opt_pk(referrer).done(),
    }
}

pub fn deposit(payer: &Pubkey, vault_owner: &Pubkey, lamports: u64) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*payer, true), w(pda::vault(vault_owner), false), r(system_program::id(), false)],
        data: Data::new("deposit").u64(lamports).done(),
    }
}

pub fn withdraw(owner: &Pubkey, lamports: u64, active_sids: &[u16]) -> Instruction {
    let vault = pda::vault(owner);
    let mut accounts = vec![w(*owner, true), w(vault, false), r(system_program::id(), false)];
    for sid in active_sids {
        accounts.push(w(pda::subscription(&vault, *sid), false));
    }
    Instruction {
        program_id: rexfun_id(),
        accounts,
        data: Data::new("withdraw").u64(lamports).done(),
    }
}

pub fn subscribe(owner: &Pubkey, sid: u16, allocation: u64) -> Instruction {
    let vault = pda::vault(owner);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*owner, true),
            w(vault, false),
            r(pda::strategy(sid), false),
            w(pda::subscription(&vault, sid), false),
            r(system_program::id(), false),
        ],
        data: Data::new("subscribe").u16(sid).u64(allocation).done(),
    }
}

pub fn set_allocation(owner: &Pubkey, sid: u16, allocation: u64) -> Instruction {
    let vault = pda::vault(owner);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*owner, true), w(vault, false), w(pda::subscription(&vault, sid), false)],
        data: Data::new("set_allocation").u16(sid).u64(allocation).done(),
    }
}

pub fn unsubscribe(owner: &Pubkey, sid: u16) -> Instruction {
    let vault = pda::vault(owner);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*owner, true), w(vault, false), w(pda::subscription(&vault, sid), false)],
        data: Data::new("unsubscribe").u16(sid).done(),
    }
}

pub fn pause_vault(owner: &Pubkey, paused: bool) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![r(*owner, true), w(pda::vault(owner), false)],
        data: Data::new("pause_vault").boolean(paused).done(),
    }
}

pub fn claim_referral(referrer: &Pubkey) -> Instruction {
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![w(*referrer, true), w(pda::referral(referrer), false)],
        data: Data::new("claim_referral").done(),
    }
}

pub fn owner_swap_rex_to_sol(
    owner: &Pubkey,
    rex_mint: &Pubkey,
    amm_program: &Pubkey,
    qty: u64,
    min_out: u64,
) -> Instruction {
    let vault = pda::vault(owner);
    let pool = pda::pool(rex_mint);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*owner, true),
            r(pda::config(), false),
            w(vault, false),
            r(*rex_mint, false),
            w(pda::ata(&vault, rex_mint), false),
            w(pool, false),
            w(pda::ata(&pool, rex_mint), false),
            r(*amm_program, false),
            r(spl_token_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("owner_swap_rex_to_sol").u64(qty).u64(min_out).done(),
    }
}

pub fn withdraw_rex(owner: &Pubkey, rex_mint: &Pubkey, qty: u64) -> Instruction {
    let vault = pda::vault(owner);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*owner, true),
            r(pda::config(), false),
            r(vault, false),
            r(*rex_mint, false),
            w(pda::ata(&vault, rex_mint), false),
            w(pda::ata(owner, rex_mint), false),
            r(spl_token_id(), false),
            r(spl_ata_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("withdraw_rex").u64(qty).done(),
    }
}

pub fn withdraw_as_rex(
    owner: &Pubkey,
    rex_mint: &Pubkey,
    amm_program: &Pubkey,
    lamports: u64,
    min_out: u64,
) -> Instruction {
    let vault = pda::vault(owner);
    let pool = pda::pool(rex_mint);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*owner, true),
            r(pda::config(), false),
            w(vault, false),
            r(*rex_mint, false),
            w(pda::ata(&vault, rex_mint), false),
            w(pda::ata(owner, rex_mint), false),
            w(pool, false),
            w(pda::ata(&pool, rex_mint), false),
            r(*amm_program, false),
            r(spl_token_id(), false),
            r(spl_ata_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("withdraw_as_rex").u64(lamports).u64(min_out).done(),
    }
}

// ── rexfun_vault: executor ───────────────────────────────────────────────────

pub struct CopyArgs {
    pub sid: u16,
    pub side: u8,
    pub amount_in: u64,
    pub min_out: u64,
    pub expected_collector_fee: u64,
    pub expected_referrer_fee: u64,
    pub cpi_data: Vec<u8>,
}

/// test_amm `swap` CPI payload for execute_copy.cpi_data.
pub fn swap_cpi_data(sol_to_token: bool, amount_in: u64, min_out: u64) -> Vec<u8> {
    Data::new("swap").boolean(sol_to_token).u64(amount_in).u64(min_out).done()
}

/// execute_copy — fixed accounts per INTERFACES §2, then the test_amm swap
/// account list (user = vault) as remaining accounts, forwarded verbatim.
#[allow(clippy::too_many_arguments)]
pub fn execute_copy(
    executor: &Pubkey,
    vault_owner: &Pubkey,
    fee_collector: &Pubkey,
    referral: Option<&Pubkey>,
    mint: &Pubkey,
    args: &CopyArgs,
) -> Instruction {
    let vault = pda::vault(vault_owner);
    let sub = pda::subscription(&vault, args.sid);
    let position = pda::position(&sub, mint);
    let pool = pda::pool(mint);
    let mut accounts = vec![
        r(pda::config(), false),
        r(pda::strategy(args.sid), false),
        w(vault, false),
        w(sub, false),
        w(position, false),
        r(*mint, false),
        w(pda::ata(&vault, mint), false),
        w(*executor, true),
        w(*fee_collector, false),
        // Anchor optional account: program id placeholder = None.
        match referral {
            Some(k) => w(*k, false),
            None => r(rexfun_id(), false),
        },
        r(test_amm_id(), false),
        r(spl_token_id(), false),
        r(spl_ata_id(), false),
        r(system_program::id(), false),
    ];
    // remaining: test_amm swap order (INTERFACES §3), user = vault PDA.
    accounts.extend([
        w(vault, false),
        r(*mint, false),
        w(pool, false),
        w(pda::ata(&pool, mint), false),
        w(pda::ata(&vault, mint), false),
        r(spl_token_id(), false),
        r(system_program::id(), false),
    ]);
    Instruction {
        program_id: rexfun_id(),
        accounts,
        data: Data::new("execute_copy")
            .u16(args.sid)
            .u8(args.side)
            .u64(args.amount_in)
            .u64(args.min_out)
            .u64(args.expected_collector_fee)
            .u64(args.expected_referrer_fee)
            .vec_u8(&args.cpi_data)
            .done(),
    }
}

pub fn convert_excess_to_rex(
    executor: &Pubkey,
    vault_owner: &Pubkey,
    rex_mint: &Pubkey,
    amm_program: &Pubkey,
    lamports: u64,
    min_out: u64,
) -> Instruction {
    let vault = pda::vault(vault_owner);
    let pool = pda::pool(rex_mint);
    Instruction {
        program_id: rexfun_id(),
        accounts: vec![
            w(*executor, true),
            r(pda::config(), false),
            w(vault, false),
            r(*rex_mint, false),
            w(pda::ata(&vault, rex_mint), false),
            w(pool, false),
            w(pda::ata(&pool, rex_mint), false),
            r(*amm_program, false),
            r(spl_token_id(), false),
            r(spl_ata_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("convert_excess_to_rex").u64(lamports).u64(min_out).done(),
    }
}

// ── test_amm (orders per INTERFACES §3 / tools/synth/src/lib.ts) ─────────────

pub fn init_pool(payer: &Pubkey, mint: &Pubkey, sol_amount: u64, token_amount: u64) -> Instruction {
    let pool = pda::pool(mint);
    Instruction {
        program_id: test_amm_id(),
        accounts: vec![
            w(*payer, true),
            r(*mint, false),
            w(pool, false),
            w(pda::ata(&pool, mint), false),
            w(pda::ata(payer, mint), false),
            r(spl_token_id(), false),
            r(spl_ata_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("init_pool").u64(sol_amount).u64(token_amount).done(),
    }
}

pub fn amm_swap(user: &Pubkey, mint: &Pubkey, sol_to_token: bool, amount_in: u64, min_out: u64) -> Instruction {
    let pool = pda::pool(mint);
    Instruction {
        program_id: test_amm_id(),
        accounts: vec![
            w(*user, true),
            r(*mint, false),
            w(pool, false),
            w(pda::ata(&pool, mint), false),
            w(pda::ata(user, mint), false),
            r(spl_token_id(), false),
            r(system_program::id(), false),
        ],
        data: Data::new("swap").boolean(sol_to_token).u64(amount_in).u64(min_out).done(),
    }
}

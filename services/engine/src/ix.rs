//! rexfun_vault instruction builders (executor-signed paths) + the test_amm
//! CPI payload the program forwards.
//!
//! `execute_copy` account order is FROZEN by INTERFACES.md §2. The
//! `convert_excess_to_rex` order is NOT pinned there — the order below is the
//! canonical order the M1 program MUST adopt (contract extension, same class
//! as the owner-ix orders in services/api/src/anchorIx.ts; flagged in
//! STATUS.md).
//!
//! Anchor wire format: 8-byte sha256("global:<name>") discriminator, args
//! borsh-encoded in declaration order. Option<Account> = the program id passed
//! in the account's slot when None (Anchor convention).

use solana_sdk::instruction::{AccountMeta, Instruction};
use solana_sdk::pubkey::Pubkey;
use solana_sdk_ids::system_program;
use spl_associated_token_account::get_associated_token_address;
use std::str::FromStr;

use crate::accounts::{
    config_pda, ix_discriminator, pool_pda, position_pda, referral_pda, strategy_pda,
    subscription_pda, vault_pda,
};
use crate::config::{ATA_PROGRAM, SPL_TOKEN_PROGRAM};
use crate::types::Side;

pub fn token_program() -> Pubkey {
    Pubkey::from_str(SPL_TOKEN_PROGRAM).expect("const pubkey")
}

pub fn ata_program() -> Pubkey {
    Pubkey::from_str(ATA_PROGRAM).expect("const pubkey")
}

fn w(pubkey: Pubkey, signer: bool) -> AccountMeta {
    AccountMeta::new(pubkey, signer)
}

fn r(pubkey: Pubkey, signer: bool) -> AccountMeta {
    AccountMeta::new_readonly(pubkey, signer)
}

// ---- borsh arg writer (little helpers; args only, no derive needed) --------

fn put_u16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_u64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_vec_u8(out: &mut Vec<u8>, v: &[u8]) {
    out.extend_from_slice(&(v.len() as u32).to_le_bytes());
    out.extend_from_slice(v);
}

// ---- test_amm swap CPI payload (INTERFACES.md §3) --------------------------

/// Instruction DATA for `test_amm::swap(sol_to_token, amount_in, min_out)` —
/// becomes `CopyArgs.cpi_data`, forwarded verbatim by the program.
pub fn test_amm_swap_data(sol_to_token: bool, amount_in: u64, min_out: u64) -> Vec<u8> {
    let mut d = ix_discriminator("swap").to_vec();
    d.push(sol_to_token as u8);
    put_u64(&mut d, amount_in);
    put_u64(&mut d, min_out);
    d
}

/// Account metas for `test_amm::swap` with the vault PDA as `user` —
/// `user(s,mut), mint, pool(mut), pool_ata(mut), user_ata(mut),
/// token_program, system_program` (INTERFACES §3). Passed as
/// remaining_accounts; the vault PDA is NOT a signer at the transaction level
/// (rexfun_vault invoke_signed adds the signature via seeds — §3 note).
pub fn test_amm_swap_metas(test_amm: &Pubkey, vault: &Pubkey, mint: &Pubkey) -> Vec<AccountMeta> {
    let pool = pool_pda(test_amm, mint);
    vec![
        w(*vault, false),
        r(*mint, false),
        w(pool, false),
        w(get_associated_token_address(&pool, mint), false),
        w(get_associated_token_address(vault, mint), false),
        r(token_program(), false),
        r(system_program::id(), false),
    ]
}

// ---- execute_copy (INTERFACES.md §2 — account order FROZEN) ----------------

pub struct CopyArgs {
    pub sid: u16,
    pub side: Side,
    /// buys: lamports in; sells: token qty in.
    pub amount_in: u64,
    pub min_out: u64,
    pub expected_collector_fee: u64,
    pub expected_referrer_fee: u64,
    pub cpi_data: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub fn execute_copy_ix(
    program: &Pubkey,
    test_amm: &Pubkey,
    executor: &Pubkey,
    fee_collector: &Pubkey,
    vault_owner: &Pubkey,
    referrer: Option<&Pubkey>,
    mint: &Pubkey,
    args: &CopyArgs,
) -> Instruction {
    let vault = vault_pda(program, vault_owner);
    let subscription = subscription_pda(program, &vault, args.sid);
    let position = position_pda(program, &subscription, mint);
    let referral_meta = match referrer {
        // Option<Account> None ⇒ program id in the slot (not writable).
        Some(rf) => w(referral_pda(program, rf), false),
        None => r(*program, false),
    };

    let mut data = ix_discriminator("execute_copy").to_vec();
    put_u16(&mut data, args.sid);
    data.push(match args.side {
        Side::Buy => 0,
        Side::Sell => 1,
    });
    put_u64(&mut data, args.amount_in);
    put_u64(&mut data, args.min_out);
    put_u64(&mut data, args.expected_collector_fee);
    put_u64(&mut data, args.expected_referrer_fee);
    put_vec_u8(&mut data, &args.cpi_data);

    // Order per INTERFACES §2: config, strategy, vault(mut), subscription(mut),
    // position(mut), mint, vault_token_ata(mut), executor(signer, mut),
    // fee_collector(mut), referral(Option, mut), amm_program, token_program,
    // associated_token_program, system_program + remaining (CPI, verbatim).
    let mut keys = vec![
        r(config_pda(program), false),
        r(strategy_pda(program, args.sid), false),
        w(vault, false),
        w(subscription, false),
        w(position, false),
        r(*mint, false),
        w(get_associated_token_address(&vault, mint), false),
        w(*executor, true),
        w(*fee_collector, false),
        referral_meta,
        r(*test_amm, false),
        r(token_program(), false),
        r(ata_program(), false),
        r(system_program::id(), false),
    ];
    keys.extend(test_amm_swap_metas(test_amm, &vault, mint));

    Instruction { program_id: *program, accounts: keys, data }
}

// ---- convert_excess_to_rex (canonical order — contract extension) ----------

/// `convert_excess_to_rex(lamports, min_out)` — executor-signed, no fee,
/// I6 post-check on-chain. Account order matches the PROGRAM's
/// `ConvertExcessToRex` struct (programs/rexfun_vault/src/lib.rs — the program
/// names pool/pool_ata so it can constrain them; audit 2026-07-26 reconciled
/// this builder to it): `executor(signer, mut), config, vault(mut), rex_mint,
/// vault_rex_ata(mut, init_if_needed), pool(mut), pool_ata(mut), amm_program,
/// token_program, associated_token_program, system_program`.
pub fn convert_excess_to_rex_ix(
    program: &Pubkey,
    test_amm: &Pubkey,
    executor: &Pubkey,
    vault_owner: &Pubkey,
    rex_mint: &Pubkey,
    lamports: u64,
    min_out: u64,
) -> Instruction {
    let vault = vault_pda(program, vault_owner);
    let mut data = ix_discriminator("convert_excess_to_rex").to_vec();
    put_u64(&mut data, lamports);
    put_u64(&mut data, min_out);

    let pool = crate::accounts::pool_pda(test_amm, rex_mint);
    let keys = vec![
        w(*executor, true),
        r(config_pda(program), false),
        w(vault, false),
        r(*rex_mint, false),
        w(get_associated_token_address(&vault, rex_mint), false),
        w(pool, false),
        w(get_associated_token_address(&pool, rex_mint), false),
        r(*test_amm, false),
        r(token_program(), false),
        r(ata_program(), false),
        r(system_program::id(), false),
    ];

    Instruction { program_id: *program, accounts: keys, data }
}

/// `close_position()` — executor path; qty == 0, rent → vault. Account order
/// matches the PROGRAM's `ClosePosition` struct (audit 2026-07-26 reconciled):
/// `signer, config, vault(mut), subscription, position(mut, close = vault)`.
pub fn close_position_ix(
    program: &Pubkey,
    executor: &Pubkey,
    vault_owner: &Pubkey,
    sid: u16,
    mint: &Pubkey,
) -> Instruction {
    let vault = vault_pda(program, vault_owner);
    let subscription = subscription_pda(program, &vault, sid);
    Instruction {
        program_id: *program,
        accounts: vec![
            r(*executor, true),
            r(config_pda(program), false),
            w(vault, false),
            r(subscription, false),
            w(position_pda(program, &subscription, mint), false),
        ],
        data: ix_discriminator("close_position").to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execute_copy_layout() {
        let program = Pubkey::new_unique();
        let amm = Pubkey::new_unique();
        let executor = Pubkey::new_unique();
        let collector = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let args = CopyArgs {
            sid: 3,
            side: Side::Buy,
            amount_in: 1_000,
            min_out: 900,
            expected_collector_fee: 0,
            expected_referrer_fee: 0,
            cpi_data: test_amm_swap_data(true, 1_000, 900),
        };
        let ix = execute_copy_ix(&program, &amm, &executor, &collector, &owner, None, &mint, &args);
        // 14 fixed + 7 remaining
        assert_eq!(ix.accounts.len(), 21);
        // discriminator + sid(2) + side(1) + 4×u64(32) + vec len(4) + cpi_data
        assert_eq!(ix.data.len(), 8 + 2 + 1 + 32 + 4 + args.cpi_data.len());
        // executor is the only tx-level signer
        assert_eq!(ix.accounts.iter().filter(|m| m.is_signer).count(), 1);
        assert!(ix.accounts[7].is_signer && ix.accounts[7].pubkey == executor);
        // referral None ⇒ program id, read-only
        assert_eq!(ix.accounts[9].pubkey, program);
        assert!(!ix.accounts[9].is_writable);
        // remaining accounts start with the vault PDA (unsigned; seeds sign)
        let vault = vault_pda(&program, &owner);
        assert_eq!(ix.accounts[14].pubkey, vault);
        assert!(!ix.accounts[14].is_signer);
    }

    #[test]
    fn swap_data_encodes_borsh() {
        let d = test_amm_swap_data(false, 7, 5);
        assert_eq!(d.len(), 8 + 1 + 8 + 8);
        assert_eq!(d[8], 0);
        assert_eq!(u64::from_le_bytes(d[9..17].try_into().unwrap()), 7);
        assert_eq!(u64::from_le_bytes(d[17..25].try_into().unwrap()), 5);
    }
}

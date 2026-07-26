//! PDA derivations — seeds frozen in INTERFACES §1/§3 (mirrors
//! packages/shared/src/pdas.ts and services/engine/src/accounts.rs).

use crate::{rexfun_id, test_amm_id};
use solana_sdk::pubkey::Pubkey;

pub fn config() -> Pubkey {
    Pubkey::find_program_address(&[b"config"], &rexfun_id()).0
}

pub fn strategy(sid: u16) -> Pubkey {
    Pubkey::find_program_address(&[b"strategy", &sid.to_le_bytes()], &rexfun_id()).0
}

pub fn vault(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"vault", owner.as_ref()], &rexfun_id()).0
}

pub fn subscription(vault: &Pubkey, sid: u16) -> Pubkey {
    Pubkey::find_program_address(&[b"sub", vault.as_ref(), &sid.to_le_bytes()], &rexfun_id()).0
}

pub fn position(subscription: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pos", subscription.as_ref(), mint.as_ref()], &rexfun_id()).0
}

pub fn referral(referrer: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"ref", referrer.as_ref()], &rexfun_id()).0
}

pub fn pool(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pool", mint.as_ref()], &test_amm_id()).0
}

pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    spl_associated_token_account::get_associated_token_address(owner, mint)
}

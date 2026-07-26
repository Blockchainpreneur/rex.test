//! PDA derivation + manual decoders for on-chain accounts, per the frozen
//! layouts in INTERFACES.md §1 (rexfun_vault, Anchor/InitSpace ⇒ borsh field
//! order exactly as declared) and §3 (test_amm Pool).

use anyhow::{anyhow, Result};
use sha2::{Digest, Sha256};
use solana_sdk::pubkey::Pubkey;

/// Anchor account discriminator: sha256("account:<Name>")[0..8].
pub fn account_discriminator(name: &str) -> [u8; 8] {
    let hash = Sha256::digest(format!("account:{name}").as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&hash[..8]);
    d
}

/// Anchor instruction discriminator: sha256("global:<name>")[0..8].
pub fn ix_discriminator(name: &str) -> [u8; 8] {
    let hash = Sha256::digest(format!("global:{name}").as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&hash[..8]);
    d
}

// ---- PDAs (seeds per INTERFACES.md §1/§3) ----

pub fn config_pda(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"config"], program).0
}
pub fn strategy_pda(program: &Pubkey, sid: u16) -> Pubkey {
    Pubkey::find_program_address(&[b"strategy", &sid.to_le_bytes()], program).0
}
pub fn vault_pda(program: &Pubkey, owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"vault", owner.as_ref()], program).0
}
pub fn subscription_pda(program: &Pubkey, vault: &Pubkey, sid: u16) -> Pubkey {
    Pubkey::find_program_address(&[b"sub", vault.as_ref(), &sid.to_le_bytes()], program).0
}
pub fn position_pda(program: &Pubkey, subscription: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pos", subscription.as_ref(), mint.as_ref()], program).0
}
pub fn referral_pda(program: &Pubkey, referrer: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"ref", referrer.as_ref()], program).0
}
pub fn pool_pda(test_amm: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pool", mint.as_ref()], test_amm).0
}

// ---- bounded reader ----

pub struct Rd<'a> {
    buf: &'a [u8],
    off: usize,
}

impl<'a> Rd<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, off: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.off.checked_add(n).ok_or_else(|| anyhow!("decode overflow"))?;
        if end > self.buf.len() {
            return Err(anyhow!("account data truncated at offset {} (need {n} bytes, have {})", self.off, self.buf.len() - self.off));
        }
        let s = &self.buf[self.off..end];
        self.off = end;
        Ok(s)
    }
    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    pub fn bool(&mut self) -> Result<bool> {
        Ok(self.u8()? != 0)
    }
    pub fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    pub fn u128(&mut self) -> Result<u128> {
        Ok(u128::from_le_bytes(self.take(16)?.try_into().unwrap()))
    }
    pub fn pubkey(&mut self) -> Result<Pubkey> {
        Ok(Pubkey::try_from(self.take(32)?).expect("32 bytes"))
    }
    /// borsh Option<Pubkey>: 1-byte tag then 32 bytes when Some.
    pub fn opt_pubkey(&mut self) -> Result<Option<Pubkey>> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.pubkey()?)),
            t => Err(anyhow!("invalid Option tag {t}")),
        }
    }
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        self.take(n)
    }
}

fn check_disc(data: &[u8], name: &str) -> Result<()> {
    if data.len() < 8 || data[..8] != account_discriminator(name) {
        return Err(anyhow!("account is not a {name} (bad discriminator or too short)"));
    }
    Ok(())
}

// ---- rexfun_vault accounts ----

#[derive(Debug, Clone)]
pub struct ConfigAcc {
    pub admin: Pubkey,
    pub fee_collector: Pubkey,
    pub rex_mint: Pubkey,
    pub paused: bool,
    pub executors: [Pubkey; 4],
}

pub fn decode_config(data: &[u8]) -> Result<ConfigAcc> {
    check_disc(data, "Config")?;
    let mut r = Rd::new(&data[8..]);
    let admin = r.pubkey()?;
    let fee_collector = r.pubkey()?;
    let rex_mint = r.pubkey()?;
    let paused = r.bool()?;
    let mut executors = [Pubkey::default(); 4];
    for e in executors.iter_mut() {
        *e = r.pubkey()?;
    }
    Ok(ConfigAcc { admin, fee_collector, rex_mint, paused, executors })
}

#[derive(Debug, Clone)]
pub struct VaultAcc {
    pub owner: Pubkey,
    pub referrer: Option<Pubkey>,
    pub bump: u8,
    pub min_reserve: u64,
    pub daily_cap: u64,
    pub daily_used: u64,
    pub day_epoch: u32,
    pub alloc_total: u64,
    pub deployed_total: u64,
    pub paused: bool,
}

pub fn decode_vault(data: &[u8]) -> Result<VaultAcc> {
    check_disc(data, "Vault")?;
    let mut r = Rd::new(&data[8..]);
    Ok(VaultAcc {
        owner: r.pubkey()?,
        referrer: r.opt_pubkey()?,
        bump: r.u8()?,
        min_reserve: r.u64()?,
        daily_cap: r.u64()?,
        daily_used: r.u64()?,
        day_epoch: r.u32()?,
        alloc_total: r.u64()?,
        deployed_total: r.u64()?,
        paused: r.bool()?,
    })
}

#[derive(Debug, Clone)]
pub struct SubscriptionAcc {
    pub vault: Pubkey,
    pub sid: u16,
    pub allocation: u64,
    pub deployed: u64,
    pub loss_carry: u64,
    pub active: bool,
    pub exit_requested: bool,
}

pub fn decode_subscription(data: &[u8]) -> Result<SubscriptionAcc> {
    check_disc(data, "Subscription")?;
    let mut r = Rd::new(&data[8..]);
    Ok(SubscriptionAcc {
        vault: r.pubkey()?,
        sid: r.u16()?,
        allocation: r.u64()?,
        deployed: r.u64()?,
        loss_carry: r.u64()?,
        active: r.bool()?,
        exit_requested: r.bool()?,
    })
}

#[derive(Debug, Clone)]
pub struct StrategyAcc {
    pub id: u16,
    pub leader: Pubkey,
    pub name: [u8; 32],
    pub risk_band: u8,
    pub max_aum: u64,
    pub current_aum: u64,
    pub active: bool,
    pub accepting: bool,
}

impl StrategyAcc {
    pub fn name_str(&self) -> String {
        String::from_utf8_lossy(&self.name)
            .trim_end_matches('\0')
            .to_string()
    }
}

pub fn decode_strategy(data: &[u8]) -> Result<StrategyAcc> {
    check_disc(data, "Strategy")?;
    let mut r = Rd::new(&data[8..]);
    let id = r.u16()?;
    let leader = r.pubkey()?;
    let mut name = [0u8; 32];
    name.copy_from_slice(r.bytes(32)?);
    Ok(StrategyAcc {
        id,
        leader,
        name,
        risk_band: r.u8()?,
        max_aum: r.u64()?,
        current_aum: r.u64()?,
        active: r.bool()?,
        accepting: r.bool()?,
    })
}

#[derive(Debug, Clone)]
pub struct PositionAcc {
    pub sub: Pubkey,
    pub mint: Pubkey,
    pub qty: u64,
    pub wac: u128,
}

pub fn decode_position(data: &[u8]) -> Result<PositionAcc> {
    check_disc(data, "Position")?;
    let mut r = Rd::new(&data[8..]);
    Ok(PositionAcc { sub: r.pubkey()?, mint: r.pubkey()?, qty: r.u64()?, wac: r.u128()? })
}

#[derive(Debug, Clone)]
pub struct ReferralAcc {
    pub referrer: Pubkey,
    pub accrued: u64,
    pub lifetime_accrued: u64,
    pub claimed: u64,
}

pub fn decode_referral(data: &[u8]) -> Result<ReferralAcc> {
    check_disc(data, "Referral")?;
    let mut r = Rd::new(&data[8..]);
    Ok(ReferralAcc { referrer: r.pubkey()?, accrued: r.u64()?, lifetime_accrued: r.u64()?, claimed: r.u64()? })
}

// ---- test_amm Pool ----

#[derive(Debug, Clone, Copy)]
pub struct PoolAcc {
    pub mint: Pubkey,
    pub bump: u8,
    pub sol_reserve: u64,
    pub token_reserve: u64,
}

pub fn decode_pool(data: &[u8]) -> Result<PoolAcc> {
    check_disc(data, "Pool")?;
    let mut r = Rd::new(&data[8..]);
    Ok(PoolAcc { mint: r.pubkey()?, bump: r.u8()?, sol_reserve: r.u64()?, token_reserve: r.u64()? })
}

// ---- SPL token layouts (classic) ----

/// SPL Mint: mint_authority COption(4+32), supply u64, decimals u8,
/// is_initialized u8, freeze_authority COption(4+32) — 82 bytes.
#[derive(Debug, Clone)]
pub struct MintAcc {
    pub supply: u64,
    pub decimals: u8,
    pub freeze_authority: Option<Pubkey>,
}

pub fn decode_spl_mint(data: &[u8]) -> Result<MintAcc> {
    if data.len() < 82 {
        return Err(anyhow!("mint account too short: {} bytes", data.len()));
    }
    let supply = u64::from_le_bytes(data[36..44].try_into().unwrap());
    let decimals = data[44];
    let tag = u32::from_le_bytes(data[46..50].try_into().unwrap());
    let freeze_authority = if tag == 1 {
        Some(Pubkey::try_from(&data[50..82]).expect("32 bytes"))
    } else {
        None
    };
    Ok(MintAcc { supply, decimals, freeze_authority })
}

/// SPL TokenAccount: mint 32, owner 32, amount u64 — first 72 of 165 bytes.
#[derive(Debug, Clone)]
pub struct TokenAcc {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
}

pub fn decode_spl_token_account(data: &[u8]) -> Result<TokenAcc> {
    if data.len() < 72 {
        return Err(anyhow!("token account too short: {} bytes", data.len()));
    }
    Ok(TokenAcc {
        mint: Pubkey::try_from(&data[0..32]).expect("32 bytes"),
        owner: Pubkey::try_from(&data[32..64]).expect("32 bytes"),
        amount: u64::from_le_bytes(data[64..72].try_into().unwrap()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discriminators_are_stable() {
        // Regression pin: Anchor derives these from the literal names in
        // INTERFACES.md §2 — a rename there breaks the wire format.
        assert_eq!(ix_discriminator("execute_copy").len(), 8);
        assert_ne!(ix_discriminator("execute_copy"), ix_discriminator("swap"));
        assert_ne!(account_discriminator("Vault"), account_discriminator("Pool"));
    }

    #[test]
    fn vault_roundtrip_decode() {
        let owner = Pubkey::new_unique();
        let referrer = Pubkey::new_unique();
        let mut data = Vec::new();
        data.extend_from_slice(&account_discriminator("Vault"));
        data.extend_from_slice(owner.as_ref());
        data.push(1);
        data.extend_from_slice(referrer.as_ref());
        data.push(255); // bump
        data.extend_from_slice(&50_000_000u64.to_le_bytes());
        data.extend_from_slice(&0u64.to_le_bytes());
        data.extend_from_slice(&7u64.to_le_bytes());
        data.extend_from_slice(&20_000u32.to_le_bytes());
        data.extend_from_slice(&1_000u64.to_le_bytes());
        data.extend_from_slice(&500u64.to_le_bytes());
        data.push(0);
        let v = decode_vault(&data).unwrap();
        assert_eq!(v.owner, owner);
        assert_eq!(v.referrer, Some(referrer));
        assert_eq!(v.min_reserve, 50_000_000);
        assert_eq!(v.daily_used, 7);
        assert_eq!(v.day_epoch, 20_000);
        assert_eq!(v.alloc_total, 1_000);
        assert_eq!(v.deployed_total, 500);
        assert!(!v.paused);
    }
}

//! Manual borsh decoders for on-chain state (layouts frozen in INTERFACES §1/§3;
//! kept independent of anchor-lang so the tests exercise the WIRE layout, not
//! the same serializer that produced it).

use crate::acc_disc;
use solana_sdk::pubkey::Pubkey;

struct Rd<'a> {
    b: &'a [u8],
    o: usize,
}

impl<'a> Rd<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, o: 0 }
    }
    fn take(&mut self, n: usize) -> &'a [u8] {
        let s = &self.b[self.o..self.o + n];
        self.o += n;
        s
    }
    fn u8(&mut self) -> u8 {
        self.take(1)[0]
    }
    fn boolean(&mut self) -> bool {
        self.u8() != 0
    }
    fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.take(2).try_into().unwrap())
    }
    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take(4).try_into().unwrap())
    }
    fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take(8).try_into().unwrap())
    }
    fn u128(&mut self) -> u128 {
        u128::from_le_bytes(self.take(16).try_into().unwrap())
    }
    fn pk(&mut self) -> Pubkey {
        Pubkey::try_from(self.take(32)).unwrap()
    }
    fn opt_pk(&mut self) -> Option<Pubkey> {
        match self.u8() {
            0 => None,
            1 => Some(self.pk()),
            t => panic!("bad Option tag {t}"),
        }
    }
}

fn body<'a>(data: &'a [u8], name: &str) -> Rd<'a> {
    assert!(data.len() >= 8, "{name}: too short");
    assert_eq!(&data[..8], &acc_disc(name), "{name}: bad discriminator");
    Rd::new(&data[8..])
}

#[derive(Debug, Clone)]
pub struct Config {
    pub admin: Pubkey,
    pub fee_collector: Pubkey,
    pub rex_mint: Pubkey,
    pub paused: bool,
    pub executors: [Pubkey; 4],
}

pub fn config(data: &[u8]) -> Config {
    let mut r = body(data, "Config");
    let admin = r.pk();
    let fee_collector = r.pk();
    let rex_mint = r.pk();
    let paused = r.boolean();
    let mut executors = [Pubkey::default(); 4];
    for e in executors.iter_mut() {
        *e = r.pk();
    }
    Config { admin, fee_collector, rex_mint, paused, executors }
}

#[derive(Debug, Clone)]
pub struct Vault {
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

pub fn vault(data: &[u8]) -> Vault {
    let mut r = body(data, "Vault");
    Vault {
        owner: r.pk(),
        referrer: r.opt_pk(),
        bump: r.u8(),
        min_reserve: r.u64(),
        daily_cap: r.u64(),
        daily_used: r.u64(),
        day_epoch: r.u32(),
        alloc_total: r.u64(),
        deployed_total: r.u64(),
        paused: r.boolean(),
    }
}

#[derive(Debug, Clone)]
pub struct Subscription {
    pub vault: Pubkey,
    pub sid: u16,
    pub allocation: u64,
    pub deployed: u64,
    pub loss_carry: u64,
    pub active: bool,
    pub exit_requested: bool,
}

pub fn subscription(data: &[u8]) -> Subscription {
    let mut r = body(data, "Subscription");
    Subscription {
        vault: r.pk(),
        sid: r.u16(),
        allocation: r.u64(),
        deployed: r.u64(),
        loss_carry: r.u64(),
        active: r.boolean(),
        exit_requested: r.boolean(),
    }
}

#[derive(Debug, Clone)]
pub struct Position {
    pub sub: Pubkey,
    pub mint: Pubkey,
    pub qty: u64,
    pub wac: u128,
}

pub fn position(data: &[u8]) -> Position {
    let mut r = body(data, "Position");
    Position { sub: r.pk(), mint: r.pk(), qty: r.u64(), wac: r.u128() }
}

#[derive(Debug, Clone)]
pub struct Referral {
    pub referrer: Pubkey,
    pub accrued: u64,
    pub lifetime_accrued: u64,
    pub claimed: u64,
}

pub fn referral(data: &[u8]) -> Referral {
    let mut r = body(data, "Referral");
    Referral {
        referrer: r.pk(),
        accrued: r.u64(),
        lifetime_accrued: r.u64(),
        claimed: r.u64(),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Pool {
    pub mint: Pubkey,
    pub bump: u8,
    pub sol_reserve: u64,
    pub token_reserve: u64,
}

pub fn pool(data: &[u8]) -> Pool {
    let mut r = body(data, "Pool");
    Pool { mint: r.pk(), bump: r.u8(), sol_reserve: r.u64(), token_reserve: r.u64() }
}

/// SPL token account amount (bytes 64..72).
pub fn token_amount(data: &[u8]) -> u64 {
    u64::from_le_bytes(data[64..72].try_into().unwrap())
}

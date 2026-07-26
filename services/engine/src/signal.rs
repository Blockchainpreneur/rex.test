//! Signal-bus upgrade stub (PRD §4.9) — interface ONLY in v1; implementation
//! is P2. Signed intents from the quant engine will one day replace on-chain
//! observation as the copy trigger. Nothing constructs these yet.

#![allow(dead_code)]

use solana_sdk::pubkey::Pubkey;

use crate::types::Side;

/// A signed trade intent from the quant engine.
#[derive(Debug, Clone)]
pub struct SignedIntent {
    pub leader: Pubkey,
    pub mint: Pubkey,
    pub side: Side,
    /// Buys: lamports; sells: token qty.
    pub notional: u64,
    /// Strictly increasing per leader — replay protection.
    pub nonce: u64,
    /// Ed25519 signature by the leader key over the canonical encoding.
    pub signature: [u8; 64],
}

impl SignedIntent {
    /// Canonical byte encoding the signature covers (frozen for P2):
    /// leader(32) ‖ mint(32) ‖ side(1) ‖ notional(8 LE) ‖ nonce(8 LE).
    pub fn signing_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(81);
        out.extend_from_slice(self.leader.as_ref());
        out.extend_from_slice(self.mint.as_ref());
        out.push(match self.side {
            Side::Buy => 0,
            Side::Sell => 1,
        });
        out.extend_from_slice(&self.notional.to_le_bytes());
        out.extend_from_slice(&self.nonce.to_le_bytes());
        out
    }
}

/// P2 source of signed intents. The v1 engine has exactly zero implementors.
pub trait SignalSource: Send + Sync {
    /// Next verified intent, or None when the bus closes.
    fn poll(&mut self) -> Option<SignedIntent>;
}

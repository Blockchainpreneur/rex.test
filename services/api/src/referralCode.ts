// Referral codes per PRD §6.4: code = first 8 chars of base58(sha256(wallet)),
// UNIQUE; on collision extend to 10 then 12 chars (schema cap — longer codes
// would fail BindRequestSchema). Row creation is first-write-wins:
// INSERT OR IGNORE keyed on wallet; an existing row is NEVER modified, so a
// wallet that first connected without a referrer stays referrer-less forever.
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type { Db } from './db.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Minimal base58 (no leading-zero handling needed for sha256 output display). */
export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out === '' ? '1' : out;
}

/** Deterministic code material for a wallet (sha256 over the 32 pubkey bytes). */
export function codeMaterial(wallet: string): string {
  const bytes = new PublicKey(wallet).toBuffer();
  return base58Encode(createHash('sha256').update(bytes).digest());
}

export function codeCandidate(wallet: string, length: 8 | 10 | 12 = 8): string {
  return codeMaterial(wallet).slice(0, length);
}

/**
 * Ensure the wallet has a referrals row (creating its code); returns the row.
 * `referrer` is only honored on the FIRST-ever insert (PRD §6.4 — never re-bind).
 */
export function ensureReferralRow(
  db: Db,
  wallet: string,
  referrer: string | null,
): { code: string; referrer: string | null; created: boolean } {
  const existing = db.getReferralRow(wallet);
  if (existing) return { code: existing.code, referrer: existing.referrer, created: false };

  const safeReferrer = referrer === wallet ? null : referrer; // referrer ≠ owner, always
  // Codes are capped at 12 chars — BindRequestSchema max(12); longer codes
  // would be permanently un-bindable. On a UNIQUE(code) race (two colliding
  // prefixes inserting concurrently, pre-check passing for both) retry with
  // the next length instead of trusting the pre-check.
  for (const len of [8, 10, 12] as const) {
    const code = codeCandidate(wallet, len);
    if (db.codeInUse(code)) continue;
    db.insertReferralRowIfAbsent(wallet, safeReferrer, code);
    const row = db.getReferralRow(wallet);
    if (row) return { code: row.code, referrer: row.referrer, created: true };
    // INSERT OR IGNORE dropped on UNIQUE(code) — collision won the race; retry longer.
  }
  throw new Error('referral code space exhausted for wallet (sha256 12-char collision)');
}

/** Resolve a short code back to the referrer wallet that owns it. */
export function walletForCode(db: Db, code: string): string | null {
  const row = db.raw
    .prepare('SELECT wallet FROM referrals WHERE code = ?')
    .get(code) as { wallet: string } | undefined;
  return row?.wallet ?? null;
}

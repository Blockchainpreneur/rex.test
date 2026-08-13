// PRD-MAINNET §7.1–§7.2 + §7.7 — referral issuance, binding and anti-abuse.
// One level, no MLM. The referrer field is IMMUTABLE once written (DB-level
// constraint in persistence; enforced here as first-write-wins).

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** §7.1 — 6 random bytes → base58 (~2^48). Randomness injected for
 *  determinism in tests and so the caller can use crypto.randomBytes. */
export function referralCodeFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== 6) throw new Error('referral code needs exactly 6 bytes');
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  do {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  } while (n > 0n);
  return out;
}

/** §7.1 — the link is issued on FIRST CONFIRMED FUNDING (state ACTIVE),
 *  never at signup: signup-time codes are farmable with empty accounts. */
export function canIssueCode(depositState: string): boolean {
  return depositState === 'ACTIVE';
}

export interface BindCheck {
  inviteeUserId: string;
  referrerUserId: string;
  /** Deposit state of the INVITEE's first funding (binding trigger). */
  inviteeDepositState: string;
  /** Solana source addresses that funded the invitee's deposit address. */
  inviteeFundingSources: string[];
  /** Solana source addresses that ever funded the REFERRER's account. */
  referrerFundingSources: string[];
  /** Invitee wallet interacted on-chain with referrer wallet before. */
  walletsInteractedOnchain: boolean;
  /** Circularity guard: the referrer's own referral ancestry, walked upward and
   *  bounded (referrerOf(referrer), referrerOf(that), …). If the invitee appears
   *  anywhere in it, binding would close a cycle (A→B→C→A), not just A↔B. */
  referrerAncestry: string[];
  /** Already-written referrer for the invitee (immutability). */
  existingReferrer: string | null;
}

export type BindVerdict =
  | { ok: true }
  | { ok: false; reason: 'not_active' | 'self' | 'immutable' | 'shared_funding_source' | 'onchain_interaction' | 'circular' };

/** §7.2 + §7.7 — binding happens at first confirmed funding, and only if no
 *  abuse signal fires. Order of checks mirrors the spec's effectiveness
 *  ranking. Device/IP heuristics are advisory and NOT modeled here (never an
 *  automatic block per §7.7). */
export function checkBind(c: BindCheck): BindVerdict {
  if (c.existingReferrer != null) return { ok: false, reason: 'immutable' };
  if (c.inviteeUserId === c.referrerUserId) return { ok: false, reason: 'self' };
  if (c.inviteeDepositState !== 'ACTIVE') return { ok: false, reason: 'not_active' };
  const refSources = new Set(c.referrerFundingSources);
  if (c.inviteeFundingSources.some((s) => refSources.has(s))) {
    return { ok: false, reason: 'shared_funding_source' };
  }
  if (c.walletsInteractedOnchain) return { ok: false, reason: 'onchain_interaction' };
  if (c.referrerAncestry.includes(c.inviteeUserId)) return { ok: false, reason: 'circular' };
  return { ok: true };
}

const MS_PER_DAY = 86_400_000;

/** §7.7.4 — first referrer payout requires the invitee to have HELD funding
 *  for ≥7 days (cuts deposit-withdraw farming). */
export function firstPayoutEligible(fundedAtMs: number, nowMs: number, minHoldDays = 7): boolean {
  return nowMs - fundedAtMs >= minHoldDays * MS_PER_DAY;
}

/** §7.2 attribution cookie/localStorage TTL. */
export const ATTRIBUTION_TTL_DAYS = 30;

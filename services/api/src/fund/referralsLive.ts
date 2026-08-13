// PRD-MAINNET §7.1/§7.2/§7.7 — referral issuance + binding over fund.db.
// Pure verdicts come from referrals.ts (checkBind); this module supplies the
// live signals and enforces write-once at the DB layer (users trigger).
import { randomBytes } from 'node:crypto';
import { canIssueCode, checkBind, referralCodeFromBytes, type BindVerdict } from './referrals.js';
import { codeCandidate } from '../referralCode.js';
import type { FundStore } from './store.js';

/** The DETERMINISTIC referral codes the engine surfaces via GET /referrals/:owner
 *  — base58(sha256(wallet)) prefix, 8→10→12 collision ladder. The invitee shares
 *  THIS code from the UI (the fund exposes no referral surface of its own), so
 *  the fund MUST issue the identical string or bind-time resolution
 *  (userByReferralCode) can never match and the 5% payout silently stays 0.
 *  Returns [] for a non-pubkey id (unit-test synthetic user) → random fallback. */
function deterministicCandidates(wallet: string): string[] {
  try {
    return ([8, 10, 12] as const).map((len) => codeCandidate(wallet, len));
  } catch {
    return [];
  }
}

/** §7.1 — issue on first confirmed funding; idempotent (one code for life). */
export function issueReferralCode(
  store: FundStore,
  userId: string,
  rand: (n: number) => Uint8Array = (n) => randomBytes(n),
): string {
  const user = store.getUser(userId);
  if (!user) throw new Error('issueReferralCode: unknown user');
  if (user.referral_code) return user.referral_code;
  if (!canIssueCode(user.funded_at_ms != null ? 'ACTIVE' : 'PENDING_SOL_CONFIRM')) {
    throw new Error('issueReferralCode: first confirmed funding required');
  }
  // Preferred: the engine-identical deterministic code, so the code the invitee
  // shares resolves here at binding (real wallets only). Same collision ladder.
  for (const code of deterministicCandidates(userId)) {
    if (store.userByReferralCode(code)) continue; // taken by another wallet
    try {
      store.setReferralCode(userId, code);
      return code;
    } catch {
      /* UNIQUE race — try a longer prefix */
    }
  }
  // Fallback (synthetic ids / exhausted ladder): random 6-byte code.
  for (let i = 0; i < 5; i++) {
    const code = referralCodeFromBytes(rand(6));
    try {
      store.setReferralCode(userId, code);
      return code;
    } catch {
      /* unique hit — regenerate */
    }
  }
  throw new Error('issueReferralCode: could not allocate a unique code');
}

export interface BindResult {
  verdict: BindVerdict;
  referrerUserId?: string;
}

/** §7.7 signal #2 — did the invitee and referrer wallets already interact
 *  on-chain? A bounded, best-effort scan (signal #1, shared funding source, is
 *  the strong one; the PRD says "no sobre-invertir" here). Walks the invitee's
 *  recent signatures and returns true if the referrer wallet appears as an
 *  account in any of them. Bounded by `maxTx` to cap RPC. Errors → false (never
 *  block a legitimate bind on an RPC hiccup). */
export interface OnchainScanReader {
  signaturesFor(address: string, opts: { until?: string; before?: string }): Promise<Array<{ signature: string }>>;
  parsedTx(signature: string): Promise<{
    transaction?: { message?: { accountKeys?: Array<{ pubkey?: { toBase58(): string } } | string> } };
  } | null>;
}
export async function walletsInteractedOnchain(
  chain: OnchainScanReader,
  inviteeWallet: string,
  referrerWallet: string,
  maxTx = 20,
): Promise<boolean> {
  try {
    const sigs = await chain.signaturesFor(inviteeWallet, {});
    let checked = 0;
    for (const s of sigs) {
      if (checked >= maxTx) break;
      checked += 1;
      const tx = await chain.parsedTx(s.signature);
      const keys = tx?.transaction?.message?.accountKeys ?? [];
      for (const k of keys) {
        const addr = typeof k === 'string' ? k : k.pubkey?.toBase58?.();
        if (addr === referrerWallet) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * §7.2 — attempt the write-once binding when the invitee's first funding
 * lands ACTIVE. `walletsInteractedOnchain` is supplied by the caller (chain
 * scan is an operator concern; §7.7 lists it as signal #2).
 */
export function tryBindReferral(
  store: FundStore,
  inviteeUserId: string,
  code: string,
  walletsInteractedOnchain = false,
): BindResult {
  const referrer = store.userByReferralCode(code);
  if (!referrer) return { verdict: { ok: false, reason: 'not_active' } };
  const invitee = store.getUser(inviteeUserId);
  if (!invitee) throw new Error('tryBindReferral: unknown invitee');

  // Walk the referrer's referral chain upward (bounded) so a longer cycle
  // A→B→C→A is caught, not just the depth-1 A↔B case. The DB trigger enforces
  // one referrer per user, so each step has at most one parent and the chain is
  // finite; the depth cap is a belt-and-suspenders guard against a malformed row.
  const referrerAncestry: string[] = [];
  let cursor: string | null = referrer.referrer_user_id;
  for (let depth = 0; cursor != null && depth < 32; depth++) {
    if (referrerAncestry.includes(cursor)) break; // pre-existing cycle — stop walking
    referrerAncestry.push(cursor);
    cursor = store.getUser(cursor)?.referrer_user_id ?? null;
  }

  const verdict = checkBind({
    inviteeUserId,
    referrerUserId: referrer.user_id,
    inviteeDepositState: invitee.funded_at_ms != null ? 'ACTIVE' : 'PENDING_SOL_CONFIRM',
    inviteeFundingSources: store.fundingSources(inviteeUserId),
    referrerFundingSources: store.fundingSources(referrer.user_id),
    walletsInteractedOnchain,
    referrerAncestry,
    existingReferrer: invitee.referrer_user_id,
  });
  if (!verdict.ok) return { verdict };
  store.bindReferrer(inviteeUserId, referrer.user_id); // DB trigger seals it
  return { verdict, referrerUserId: referrer.user_id };
}

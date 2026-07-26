// Referral code + binding semantics — PRD §6.4.
import { createHash } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/db.js';
import {
  base58Encode,
  codeCandidate,
  codeMaterial,
  ensureReferralRow,
  walletForCode,
} from '../src/referralCode.js';

let db: Db;
beforeEach(() => {
  db = new Db(':memory:');
});
afterEach(() => db.close());

const w = (): string => Keypair.generate().publicKey.toBase58();

describe('code derivation', () => {
  it('code = first 8 chars of base58(sha256(wallet)), deterministic', () => {
    const wallet = w();
    const expected = base58Encode(
      createHash('sha256').update(new PublicKey(wallet).toBuffer()).digest(),
    ).slice(0, 8);
    expect(codeCandidate(wallet, 8)).toBe(expected);
    expect(codeCandidate(wallet, 8)).toHaveLength(8);
    expect(codeCandidate(wallet, 8)).toBe(codeCandidate(wallet, 8));
  });

  it('fresh wallet gets its 8-char code at row creation', () => {
    const wallet = w();
    const { code, created } = ensureReferralRow(db, wallet, null);
    expect(created).toBe(true);
    expect(code).toBe(codeCandidate(wallet, 8));
    expect(code).toHaveLength(8);
  });

  it('collision falls back to 10 chars', () => {
    const victim = w();
    const squatter = w();
    // squat the victim's 8-char code (UNIQUE index would reject a duplicate)
    db.insertReferralRowIfAbsent(squatter, null, codeCandidate(victim, 8));

    const { code } = ensureReferralRow(db, victim, null);
    expect(code).toHaveLength(10);
    expect(code).toBe(codeCandidate(victim, 10));
    expect(code.startsWith(codeCandidate(victim, 8))).toBe(true); // same material
    expect(code).toBe(codeMaterial(victim).slice(0, 10));
  });

  it('codes resolve back to their owner wallet', () => {
    const wallet = w();
    const { code } = ensureReferralRow(db, wallet, null);
    expect(walletForCode(db, code)).toBe(wallet);
    expect(walletForCode(db, 'zzzzzzzz')).toBeNull();
  });
});

describe('binding — first-bind-wins, never re-bind', () => {
  it('first-ever connect with a referrer binds it', () => {
    const referrer = w();
    const invitee = w();
    ensureReferralRow(db, referrer, null);
    const res = ensureReferralRow(db, invitee, referrer);
    expect(res.created).toBe(true);
    expect(res.referrer).toBe(referrer);
    expect(db.countInvited(referrer)).toBe(1);
  });

  it('an existing binding is never overwritten', () => {
    const refA = w();
    const refB = w();
    const invitee = w();
    ensureReferralRow(db, invitee, refA);

    const second = ensureReferralRow(db, invitee, refB);
    expect(second.created).toBe(false);
    expect(second.referrer).toBe(refA);
    expect(db.getReferralRow(invitee)?.referrer).toBe(refA);
  });

  it('no referrer at first connect = permanently none', () => {
    const invitee = w();
    const lateRef = w();
    ensureReferralRow(db, invitee, null); // first-ever connect, no code

    const later = ensureReferralRow(db, invitee, lateRef);
    expect(later.created).toBe(false);
    expect(later.referrer).toBeNull();
    expect(db.getReferralRow(invitee)?.referrer).toBeNull();
  });

  it('self-referral binds nothing', () => {
    const wallet = w();
    const res = ensureReferralRow(db, wallet, wallet);
    expect(res.referrer).toBeNull();
  });

  it('INSERT OR IGNORE keeps the original row verbatim (code + bound_at)', () => {
    const invitee = w();
    const refA = w();
    ensureReferralRow(db, invitee, refA);
    const before = db.getReferralRow(invitee);

    ensureReferralRow(db, invitee, w());
    const after = db.getReferralRow(invitee);
    expect(after).toEqual(before);
  });
});

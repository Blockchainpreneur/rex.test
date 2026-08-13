// /tx/prepare composition tests — pure composeTx + in-memory sqlite for the
// referrer-injection path. No RPC, no servers.
import { createHash } from 'node:crypto';
import { Keypair, Transaction } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REXFUN_VAULT_PROGRAM_ID, TEST_AMM_PROGRAM_ID, vaultPda } from '@rexfun/shared';
import {
  anchorDiscriminator,
  composeTx,
  toBase64Unsigned,
  type ComposeCtx,
} from '../src/anchorIx.js';
import { Db } from '../src/db.js';
import { ensureReferralRow } from '../src/referralCode.js';

const owner = Keypair.generate().publicKey;
const referrerKp = Keypair.generate().publicKey;
const rexMint = Keypair.generate().publicKey;
const blockhash = Keypair.generate().publicKey.toBase58(); // any valid 32-byte b58

function ctx(overrides: Partial<ComposeCtx> = {}): ComposeCtx {
  return {
    vaultExists: true,
    referrer: null,
    activeSids: [],
    rexMint,
    ammProgram: TEST_AMM_PROGRAM_ID,
    blockhash,
    lastValidBlockHeight: 12_345,
    ...overrides,
  };
}

let db: Db;
beforeEach(() => {
  db = new Db(':memory:');
  // engine-owned table needed read-only by prepare context building
  db.raw.exec(`CREATE TABLE IF NOT EXISTS subscriptions(
    vault TEXT, sid INTEGER, allocation INTEGER, deployed INTEGER DEFAULT 0,
    loss_carry INTEGER DEFAULT 0, active INTEGER, exit_requested INTEGER DEFAULT 0,
    PRIMARY KEY(vault, sid))`);
});
afterEach(() => db.close());

describe('anchor discriminators', () => {
  it('are sha256("global:<name>") prefixes', () => {
    for (const name of ['init_vault', 'deposit', 'withdraw', 'claim_referral', 'execute_copy']) {
      const expected = createHash('sha256')
        .update(`global:${name}`)
        .digest()
        .subarray(0, 8);
      expect(Array.from(anchorDiscriminator(name))).toEqual(Array.from(expected));
    }
  });

  it('execute_copy exact bytes (regression)', () => {
    expect(Array.from(anchorDiscriminator('execute_copy'))).toEqual([
      7, 22, 233, 102, 245, 172, 231, 7,
    ]);
  });

  it('init_vault exact bytes (regression)', () => {
    expect(Array.from(anchorDiscriminator('init_vault'))).toEqual([
      77, 79, 85, 150, 33, 217, 52, 106,
    ]);
  });
});

describe('deposit_init', () => {
  it('composes init_vault + deposit for a new wallet, injecting the bound referrer', () => {
    // Bind via the referrals table exactly as first-connect does (PRD §6.4).
    ensureReferralRow(db, referrerKp.toBase58(), null);
    ensureReferralRow(db, owner.toBase58(), referrerKp.toBase58());
    const row = db.getReferralRow(owner.toBase58());
    expect(row?.referrer).toBe(referrerKp.toBase58());

    const tx = composeTx(
      'deposit_init',
      owner,
      { lamports: 1_000_000_000n },
      ctx({ vaultExists: false, referrer: referrerKp }),
    );

    expect(tx.instructions).toHaveLength(2);
    const [init, dep] = tx.instructions;
    expect(init!.programId.equals(REXFUN_VAULT_PROGRAM_ID)).toBe(true);
    expect(Array.from(init!.data.subarray(0, 8))).toEqual([77, 79, 85, 150, 33, 217, 52, 106]);
    // borsh Option<Pubkey>: tag 1 + referrer bytes — the injected referrer
    expect(init!.data[8]).toBe(1);
    expect(Array.from(init!.data.subarray(9, 41))).toEqual(Array.from(referrerKp.toBuffer()));
    // owner signs; vault PDA present
    expect(init!.keys[0]!.pubkey.equals(owner)).toBe(true);
    expect(init!.keys[0]!.isSigner).toBe(true);
    expect(init!.keys[1]!.pubkey.equals(vaultPda(owner))).toBe(true);

    expect(Array.from(dep!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('deposit')),
    );
    expect(dep!.data.readBigUInt64LE(8)).toBe(1_000_000_000n);
    expect(tx.feePayer?.equals(owner)).toBe(true);
  });

  it('skips init_vault when the vault PDA already exists', () => {
    const tx = composeTx('deposit_init', owner, { lamports: 5n }, ctx({ vaultExists: true }));
    expect(tx.instructions).toHaveLength(1);
    expect(Array.from(tx.instructions[0]!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('deposit')),
    );
  });

  it('encodes Option::None when no referrer was ever bound', () => {
    const tx = composeTx('deposit_init', owner, { lamports: 5n }, ctx({ vaultExists: false }));
    expect(tx.instructions[0]!.data[8]).toBe(0);
    expect(tx.instructions[0]!.data).toHaveLength(9); // disc + None tag
  });
});

describe('claim', () => {
  it('composes claim_referral signed by the referrer only', () => {
    const tx = composeTx('claim', owner, {}, ctx());
    expect(tx.instructions).toHaveLength(1);
    const ix = tx.instructions[0]!;
    expect(Array.from(ix.data)).toEqual(Array.from(anchorDiscriminator('claim_referral')));
    expect(ix.keys[0]!.pubkey.equals(owner)).toBe(true);
    expect(ix.keys[0]!.isSigner).toBe(true);
  });
});

describe('withdraw_with_unwind', () => {
  it('is ONE transaction with exactly 2 ix: owner_swap_rex_to_sol then withdraw', () => {
    const tx = composeTx(
      'withdraw_with_unwind',
      owner,
      { lamports: 300_000_000n, rexQty: 42n, minOut: 1n },
      ctx({ activeSids: [1, 3] }),
    );
    expect(tx.instructions).toHaveLength(2);
    const [swap, wd] = tx.instructions;
    expect(Array.from(swap!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('owner_swap_rex_to_sol')),
    );
    expect(swap!.data.readBigUInt64LE(8)).toBe(42n);
    expect(swap!.data.readBigUInt64LE(16)).toBe(1n);
    expect(Array.from(wd!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('withdraw')),
    );
    expect(wd!.data.readBigUInt64LE(8)).toBe(300_000_000n);
    // active subscription PDAs appended for pro-rata shrink (A12)
    expect(wd!.keys.length).toBe(3 + 2);
  });

  it('fails without REX mint configured', () => {
    expect(() =>
      composeTx(
        'withdraw_with_unwind',
        owner,
        { lamports: 1n, rexQty: 1n, minOut: 0n },
        ctx({ rexMint: null }),
      ),
    ).toThrow(/REX_MINT/);
  });
});

describe('withdraw_rex', () => {
  it('composes both legs: withdraw_rex delivery then withdraw_as_rex swap', () => {
    const tx = composeTx(
      'withdraw_rex',
      owner,
      { rexQty: 42n, lamports: 300_000_000n, minOut: 7n },
      ctx(),
    );
    expect(tx.instructions).toHaveLength(2);
    const [deliver, swap] = tx.instructions;
    expect(Array.from(deliver!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('withdraw_rex')),
    );
    expect(deliver!.data.readBigUInt64LE(8)).toBe(42n);
    expect(Array.from(swap!.data.subarray(0, 8))).toEqual(
      Array.from(anchorDiscriminator('withdraw_as_rex')),
    );
    expect(swap!.data.readBigUInt64LE(8)).toBe(300_000_000n);
    expect(swap!.data.readBigUInt64LE(16)).toBe(7n);
    // owner signs both legs; fee payer = owner
    expect(deliver!.keys[0]!.pubkey.equals(owner)).toBe(true);
    expect(deliver!.keys[0]!.isSigner).toBe(true);
    expect(swap!.keys[0]!.isSigner).toBe(true);
  });

  it('composes a single leg when the other is absent', () => {
    const rexOnly = composeTx('withdraw_rex', owner, { rexQty: 5n }, ctx());
    expect(rexOnly.instructions).toHaveLength(1);
    const swapOnly = composeTx(
      'withdraw_rex',
      owner,
      { lamports: 10n, minOut: 0n },
      ctx(),
    );
    expect(swapOnly.instructions).toHaveLength(1);
  });

  it('rejects when both legs are empty or REX mint is missing', () => {
    expect(() => composeTx('withdraw_rex', owner, {}, ctx())).toThrow(/rexQty or lamports/);
    expect(() =>
      composeTx('withdraw_rex', owner, { rexQty: 1n }, ctx({ rexMint: null })),
    ).toThrow(/REX_MINT/);
  });
});

describe('serialization', () => {
  it('produces an unsigned base64 tx with owner fee payer that round-trips', () => {
    const tx = composeTx('unsubscribe', owner, { sid: 2 }, ctx());
    const b64 = toBase64Unsigned(tx);
    const decoded = Transaction.from(Buffer.from(b64, 'base64'));
    expect(decoded.feePayer?.equals(owner)).toBe(true);
    expect(decoded.signatures.every((s) => s.signature === null)).toBe(true); // server NEVER signs
    expect(decoded.instructions).toHaveLength(1);
  });

  it('rejects unknown kinds and missing params', () => {
    expect(() => composeTx('nope', owner, {}, ctx())).toThrow(/unknown/);
    expect(() => composeTx('withdraw', owner, {}, ctx())).toThrow(/lamports/);
    expect(() => composeTx('subscribe', owner, { sid: 1 }, ctx())).toThrow(/allocation/);
  });
});

describe('mainnet guard', () => {
  it('refuses /tx/prepare on mainnet — the devnet program does not exist there', async () => {
    const { default: Fastify } = await import('fastify');
    const { registerPrepareRoutes } = await import('../src/routes/prepare.js');
    const { ENV } = await import('../src/env.js');
    const prev = ENV.NETWORK;
    ENV.NETWORK = 'mainnet';
    try {
      const app = Fastify();
      registerPrepareRoutes(app, db, {} as never); // guard fires before chain/db are touched
      const r = await app.inject({
        method: 'POST',
        url: '/tx/prepare',
        payload: { kind: 'deposit_init', owner: owner.toBase58(), params: { lamports: 1 } },
      });
      expect(r.statusCode).toBe(404);
      expect(r.json().error).toMatch(/mainnet/);
    } finally {
      ENV.NETWORK = prev;
    }
  });
});

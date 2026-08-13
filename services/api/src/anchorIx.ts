// Anchor instruction building without anchor-ts: discriminator = first 8 bytes
// of sha256("global:<snake_case_name>") (names exact per INTERFACES §2), args
// borsh-encoded in declaration order.
//
// ⚠ ACCOUNT ORDERS: INTERFACES §2 pins the account order for execute_copy only.
// The owner-facing instruction account orders below are the canonical orders the
// M1 program MUST adopt (or this file must be updated in lockstep). Flagged in
// STATUS/report — they are a contract extension, not an INTERFACES deviation.
//
// This module is PURE — no RPC, no DB, no signing. Fee payer is always the
// owner; the server never touches a private key.
import { createHash } from 'node:crypto';
import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  configPda,
  poolPda,
  referralPda,
  strategyPda,
  subscriptionPda,
  vaultPda,
  REXFUN_VAULT_PROGRAM_ID,
} from '@rexfun/shared';

export const TOKEN_PROGRAM_ID = new PublicKey(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
);
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
);

export function anchorDiscriminator(ixName: string): Buffer {
  return createHash('sha256').update(`global:${ixName}`).digest().subarray(0, 8);
}

// ── borsh arg writers ────────────────────────────────────────────────────────

export function u16le(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

export function u64le(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

export function optionPubkey(k: PublicKey | null): Buffer {
  return k === null
    ? Buffer.from([0])
    : Buffer.concat([Buffer.from([1]), k.toBuffer()]);
}

function data(ixName: string, ...args: Buffer[]): Buffer {
  return Buffer.concat([anchorDiscriminator(ixName), ...args]);
}

/** ATA derivation — no @solana/spl-token dependency needed. */
export function associatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

// ── instruction builders (fee payer/signer = owner, always) ──────────────────

const PROGRAM = REXFUN_VAULT_PROGRAM_ID;

type Meta = { pubkey: PublicKey; isSigner: boolean; isWritable: boolean };
const w = (pubkey: PublicKey, isSigner = false): Meta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): Meta => ({ pubkey, isSigner, isWritable: false });

export function initVaultIx(owner: PublicKey, referrer: PublicKey | null): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [w(owner, true), w(vaultPda(owner)), r(SystemProgram.programId)],
    data: data('init_vault', optionPubkey(referrer)),
  });
}

export function depositIx(payer: PublicKey, vaultOwner: PublicKey, lamports: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [w(payer, true), w(vaultPda(vaultOwner)), r(SystemProgram.programId)],
    data: data('deposit', u64le(lamports)),
  });
}

/**
 * withdraw — owner only, forever. Active subscription PDAs are appended as
 * remaining accounts so the program can shrink allocations pro-rata (PRD A12).
 */
export function withdrawIx(
  owner: PublicKey,
  lamports: bigint,
  activeSids: readonly number[],
): TransactionInstruction {
  const vault = vaultPda(owner);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      w(owner, true),
      w(vault),
      r(SystemProgram.programId),
      ...activeSids.map((sid) => w(subscriptionPda(vault, sid))),
    ],
    data: data('withdraw', u64le(lamports)),
  });
}

export function subscribeIx(owner: PublicKey, sid: number, allocation: bigint): TransactionInstruction {
  const vault = vaultPda(owner);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      w(owner, true),
      w(vault),
      r(strategyPda(sid)),
      w(subscriptionPda(vault, sid)),
      r(SystemProgram.programId),
    ],
    data: data('subscribe', u16le(sid), u64le(allocation)),
  });
}

export function setAllocationIx(owner: PublicKey, sid: number, allocation: bigint): TransactionInstruction {
  const vault = vaultPda(owner);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [w(owner, true), w(vault), w(subscriptionPda(vault, sid))],
    data: data('set_allocation', u16le(sid), u64le(allocation)),
  });
}

export function unsubscribeIx(owner: PublicKey, sid: number): TransactionInstruction {
  const vault = vaultPda(owner);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [w(owner, true), w(vault), w(subscriptionPda(vault, sid))],
    data: data('unsubscribe', u16le(sid)),
  });
}

export function claimReferralIx(referrer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [w(referrer, true), w(referralPda(referrer))],
    data: data('claim_referral'),
  });
}

/**
 * owner_swap_rex_to_sol — input mint == config.rex_mint, no fee, whitelist CPI.
 * Devnet venue = test_amm pool for the REX mint; pool accounts appended so the
 * program can CPI with the vault PDA as `user`.
 */
export function ownerSwapRexToSolIx(
  owner: PublicKey,
  rexMint: PublicKey,
  ammProgram: PublicKey,
  qty: bigint,
  minOut: bigint,
): TransactionInstruction {
  const vault = vaultPda(owner);
  const pool = poolPda(rexMint);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      w(owner, true),
      r(configPda()),
      w(vault),
      r(rexMint),
      w(associatedTokenAddress(vault, rexMint)),
      w(pool),
      w(associatedTokenAddress(pool, rexMint)),
      r(ammProgram),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data: data('owner_swap_rex_to_sol', u64le(qty), u64le(minOut)),
  });
}

/** Owner: withdraw already-converted REX (vault ATA → owner ATA). */
export function withdrawRexIx(
  owner: PublicKey,
  rexMint: PublicKey,
  qty: bigint,
): TransactionInstruction {
  const vault = vaultPda(owner);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      w(owner, true),
      r(configPda()),
      r(vault),
      r(rexMint),
      w(associatedTokenAddress(vault, rexMint)),
      w(associatedTokenAddress(owner, rexMint)),
      r(TOKEN_PROGRAM_ID),
      r(ASSOCIATED_TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data: data('withdraw_rex', u64le(qty)),
  });
}

/** Owner: swap free SOL → REX and deliver to the owner ATA, one instruction. */
export function withdrawAsRexIx(
  owner: PublicKey,
  rexMint: PublicKey,
  ammProgram: PublicKey,
  lamports: bigint,
  minOut: bigint,
): TransactionInstruction {
  const vault = vaultPda(owner);
  const pool = poolPda(rexMint);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      w(owner, true),
      r(configPda()),
      w(vault),
      r(rexMint),
      w(associatedTokenAddress(vault, rexMint)),
      w(associatedTokenAddress(owner, rexMint)),
      w(pool),
      w(associatedTokenAddress(pool, rexMint)),
      r(ammProgram),
      r(TOKEN_PROGRAM_ID),
      r(ASSOCIATED_TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data: data('withdraw_as_rex', u64le(lamports), u64le(minOut)),
  });
}

// ── pure tx composition (deps injected; route supplies chain/db context) ─────

export interface ComposeCtx {
  /** Does the Vault PDA already exist on chain? */
  vaultExists: boolean;
  /** Bound referrer from the referrals table (null = none, permanently). */
  referrer: PublicKey | null;
  /** Active sids from the subscriptions mirror (withdraw pro-rata shrink). */
  activeSids: readonly number[];
  rexMint: PublicKey | null;
  ammProgram: PublicKey;
  blockhash: string;
  lastValidBlockHeight: number;
}

export type PrepareParams = {
  lamports?: bigint;
  sid?: number;
  allocation?: bigint;
  rexQty?: bigint;
  minOut?: bigint;
};

export function composeTx(
  kind: string,
  owner: PublicKey,
  params: PrepareParams,
  ctx: ComposeCtx,
): Transaction {
  const tx = new Transaction({
    feePayer: owner,
    blockhash: ctx.blockhash,
    lastValidBlockHeight: ctx.lastValidBlockHeight,
  });

  const need = <T>(v: T | undefined, name: string): T => {
    if (v === undefined) throw new Error(`missing param: ${name}`);
    return v;
  };

  switch (kind) {
    case 'deposit_init': {
      const lamports = need(params.lamports, 'lamports');
      if (!ctx.vaultExists) tx.add(initVaultIx(owner, ctx.referrer)); // referrer injected per PRD §6.4
      tx.add(depositIx(owner, owner, lamports));
      break;
    }
    case 'withdraw': {
      tx.add(withdrawIx(owner, need(params.lamports, 'lamports'), ctx.activeSids));
      break;
    }
    case 'withdraw_with_unwind': {
      // ONE transaction, one signature: unwind REX → SOL, then withdraw (PRD §2.4).
      if (ctx.rexMint === null) throw new Error('REX_MINT not configured');
      tx.add(
        ownerSwapRexToSolIx(
          owner,
          ctx.rexMint,
          ctx.ammProgram,
          need(params.rexQty, 'rexQty'),
          need(params.minOut, 'minOut'),
        ),
      );
      tx.add(withdrawIx(owner, need(params.lamports, 'lamports'), ctx.activeSids));
      break;
    }
    case 'withdraw_rex': {
      // Product default (user directive 2026-08-04): withdrawals pay out in
      // $REX. Two owner-signed legs, ONE transaction: deliver already-
      // converted vault REX (rexQty), and/or swap free SOL → REX and deliver
      // (lamports + minOut). Either leg may be omitted; not both.
      if (ctx.rexMint === null) throw new Error('REX_MINT not configured');
      const rexQty = params.rexQty ?? 0n;
      const lamports = params.lamports ?? 0n;
      if (rexQty <= 0n && lamports <= 0n) {
        throw new Error('missing param: rexQty or lamports');
      }
      if (rexQty > 0n) tx.add(withdrawRexIx(owner, ctx.rexMint, rexQty));
      if (lamports > 0n) {
        tx.add(
          withdrawAsRexIx(
            owner,
            ctx.rexMint,
            ctx.ammProgram,
            lamports,
            need(params.minOut, 'minOut'),
          ),
        );
      }
      break;
    }
    case 'subscribe': {
      tx.add(subscribeIx(owner, need(params.sid, 'sid'), need(params.allocation, 'allocation')));
      break;
    }
    case 'set_allocation': {
      tx.add(setAllocationIx(owner, need(params.sid, 'sid'), need(params.allocation, 'allocation')));
      break;
    }
    case 'unsubscribe': {
      tx.add(unsubscribeIx(owner, need(params.sid, 'sid')));
      break;
    }
    case 'claim': {
      tx.add(claimReferralIx(owner));
      break;
    }
    default:
      throw new Error(`unknown prepare kind: ${kind}`);
  }
  return tx;
}

/** Serialize unsigned (owner signs client-side). */
export function toBase64Unsigned(tx: Transaction): string {
  return tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString('base64');
}

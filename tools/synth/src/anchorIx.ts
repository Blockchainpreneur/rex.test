/**
 * anchorIx.ts — build Anchor-compatible instructions WITHOUT an IDL.
 *
 * Anchor global instruction discriminator = sha256("global:<snake_case_name>")[0..8].
 * Args are borsh-encoded in declaration order, appended after the discriminator.
 * Account orders come from INTERFACES.md §2/§3 (frozen contract).
 */
import { createHash } from 'node:crypto';
import { PublicKey, TransactionInstruction, type AccountMeta } from '@solana/web3.js';

export function anchorDiscriminator(snakeCaseIxName: string): Buffer {
  return createHash('sha256').update(`global:${snakeCaseIxName}`).digest().subarray(0, 8);
}

/** Minimal borsh writer covering everything the synth tools need. */
export class BorshWriter {
  private readonly chunks: Buffer[] = [];

  u8(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new Error(`u8 out of range: ${n}`);
    const b = Buffer.alloc(1);
    b.writeUInt8(n);
    this.chunks.push(b);
    return this;
  }

  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }

  u16(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`);
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    this.chunks.push(b);
    return this;
  }

  u32(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`u32 out of range: ${n}`);
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    this.chunks.push(b);
    return this;
  }

  u64(v: bigint): this {
    if (v < 0n || v > 0xffffffffffffffffn) throw new Error(`u64 out of range: ${v}`);
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    this.chunks.push(b);
    return this;
  }

  u128(v: bigint): this {
    if (v < 0n || v >= 1n << 128n) throw new Error(`u128 out of range: ${v}`);
    const b = Buffer.alloc(16);
    b.writeBigUInt64LE(v & 0xffffffffffffffffn, 0);
    b.writeBigUInt64LE(v >> 64n, 8);
    this.chunks.push(b);
    return this;
  }

  pubkey(pk: PublicKey): this {
    this.chunks.push(Buffer.from(pk.toBytes()));
    return this;
  }

  /** Option<Pubkey>: 0x00 = None, 0x01 + 32 bytes = Some. */
  optionPubkey(pk: PublicKey | null): this {
    if (pk === null) return this.u8(0);
    this.u8(1);
    return this.pubkey(pk);
  }

  /** Fixed-size byte array, e.g. name: [u8; 32] (utf8, zero-padded, truncated). */
  fixedUtf8(s: string, len: number): this {
    const b = Buffer.alloc(len);
    Buffer.from(s, 'utf8').copy(b, 0, 0, len);
    this.chunks.push(b);
    return this;
  }

  fixedBytes(bytes: Uint8Array, len: number): this {
    if (bytes.length !== len) throw new Error(`fixedBytes: expected ${len}, got ${bytes.length}`);
    this.chunks.push(Buffer.from(bytes));
    return this;
  }

  /** Vec<u8>: u32 length prefix + raw bytes. */
  vecU8(bytes: Uint8Array): this {
    this.u32(bytes.length);
    this.chunks.push(Buffer.from(bytes));
    return this;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export function buildAnchorIx(
  programId: PublicKey,
  ixName: string,
  args: BorshWriter,
  keys: AccountMeta[],
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys,
    data: Buffer.concat([anchorDiscriminator(ixName), args.toBuffer()]),
  });
}

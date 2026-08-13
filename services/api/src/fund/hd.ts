// PRD-MAINNET §1.1 — deterministic per-user deposit addresses.
// SLIP-0010 ed25519 (hardened-only, per the spec of the curve) implemented on
// node:crypto directly — no extra dependency; verified against the official
// SLIP-0010 test vectors in test/fundhd.test.ts.
//
// Path: m/44'/501'/{deposit_index}'/0' (Solana convention; index allocated
// once per user in fund.db and never reused).
import { createHmac } from 'node:crypto';
import { Keypair } from '@solana/web3.js';

const HARDENED = 0x80000000;

export interface Slip10Node {
  key: Buffer; // 32-byte private key
  chainCode: Buffer; // 32 bytes
}

export function slip10MasterFromSeed(seed: Buffer): Slip10Node {
  const I = createHmac('sha512', 'ed25519 seed').update(seed).digest();
  return { key: I.subarray(0, 32), chainCode: I.subarray(32) };
}

/** ed25519 supports HARDENED derivation only; `index` is the logical index
 *  (the hardened bit is applied here). */
export function slip10DeriveChild(parent: Slip10Node, index: number): Slip10Node {
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED) {
    throw new Error(`slip10: bad child index ${index}`);
  }
  const data = Buffer.alloc(1 + 32 + 4);
  data[0] = 0x00;
  parent.key.copy(data, 1);
  data.writeUInt32BE(index + HARDENED, 33);
  const I = createHmac('sha512', parent.chainCode).update(data).digest();
  return { key: I.subarray(0, 32), chainCode: I.subarray(32) };
}

export function slip10DerivePath(seed: Buffer, path: number[]): Slip10Node {
  let node = slip10MasterFromSeed(seed);
  for (const idx of path) node = slip10DeriveChild(node, idx);
  return node;
}

/** The user's deposit keypair: m/44'/501'/{depositIndex}'/0'. */
export function depositKeypair(masterSeed: Buffer, depositIndex: number): Keypair {
  const node = slip10DerivePath(masterSeed, [44, 501, depositIndex, 0]);
  return Keypair.fromSeed(new Uint8Array(node.key));
}

export function depositAddress(masterSeed: Buffer, depositIndex: number): string {
  return depositKeypair(masterSeed, depositIndex).publicKey.toBase58();
}

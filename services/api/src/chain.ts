// Chain-first reads: Vault + Referral PDAs decoded straight from account data.
// Anchor account layout = 8-byte discriminator then borsh-serialized fields, in
// the exact field order of INTERFACES §1.
import { Connection, PublicKey } from '@solana/web3.js';
import { ENV } from './env.js';

export interface VaultAccount {
  owner: PublicKey;
  referrer: PublicKey | null;
  bump: number;
  minReserve: bigint;
  dailyCap: bigint;
  dailyUsed: bigint;
  dayEpoch: number;
  allocTotal: bigint;
  deployedTotal: bigint;
  paused: boolean;
}

export interface ReferralAccount {
  referrer: PublicKey;
  accrued: bigint;
  lifetimeAccrued: bigint;
  claimed: bigint;
}

class BorshReader {
  private off: number;
  constructor(private readonly buf: Buffer, skipDiscriminator = true) {
    this.off = skipDiscriminator ? 8 : 0;
  }
  u8(): number {
    const v = this.buf.readUInt8(this.off);
    this.off += 1;
    return v;
  }
  u32(): number {
    const v = this.buf.readUInt32LE(this.off);
    this.off += 4;
    return v;
  }
  u64(): bigint {
    const v = this.buf.readBigUInt64LE(this.off);
    this.off += 8;
    return v;
  }
  bool(): boolean {
    return this.u8() === 1;
  }
  pubkey(): PublicKey {
    const v = new PublicKey(this.buf.subarray(this.off, this.off + 32));
    this.off += 32;
    return v;
  }
  optionPubkey(): PublicKey | null {
    return this.u8() === 1 ? this.pubkey() : null;
  }
}

export function decodeVaultAccount(data: Buffer): VaultAccount {
  const r = new BorshReader(data);
  return {
    owner: r.pubkey(),
    referrer: r.optionPubkey(),
    bump: r.u8(),
    minReserve: r.u64(),
    dailyCap: r.u64(),
    dailyUsed: r.u64(),
    dayEpoch: r.u32(),
    allocTotal: r.u64(),
    deployedTotal: r.u64(),
    paused: r.bool(),
  };
}

export function decodeReferralAccount(data: Buffer): ReferralAccount {
  const r = new BorshReader(data);
  return {
    referrer: r.pubkey(),
    accrued: r.u64(),
    lifetimeAccrued: r.u64(),
    claimed: r.u64(),
  };
}

export interface VaultOnChain {
  lamports: bigint;
  account: VaultAccount;
}

export class Chain {
  readonly connection: Connection;

  constructor(rpcUrl: string = ENV.RPC_HTTP_URL) {
    this.connection = new Connection(rpcUrl, 'confirmed');
  }

  async getVault(pda: PublicKey): Promise<VaultOnChain | null> {
    const info = await this.connection.getAccountInfo(pda);
    if (!info) return null;
    return {
      lamports: BigInt(info.lamports),
      account: decodeVaultAccount(info.data),
    };
  }

  async getReferral(pda: PublicKey): Promise<ReferralAccount | null> {
    const info = await this.connection.getAccountInfo(pda);
    if (!info) return null;
    return decodeReferralAccount(info.data);
  }

  async latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    return this.connection.getLatestBlockhash('confirmed');
  }
}

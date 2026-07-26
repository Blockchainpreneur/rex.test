import { PublicKey } from '@solana/web3.js';
import { REXFUN_VAULT_PROGRAM_ID, TEST_AMM_PROGRAM_ID } from './constants.js';

const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };

export const configPda = () =>
  PublicKey.findProgramAddressSync([Buffer.from('config')], REXFUN_VAULT_PROGRAM_ID)[0];
export const strategyPda = (id: number) =>
  PublicKey.findProgramAddressSync([Buffer.from('strategy'), u16le(id)], REXFUN_VAULT_PROGRAM_ID)[0];
export const vaultPda = (owner: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from('vault'), owner.toBuffer()], REXFUN_VAULT_PROGRAM_ID)[0];
export const subscriptionPda = (vault: PublicKey, sid: number) =>
  PublicKey.findProgramAddressSync([Buffer.from('sub'), vault.toBuffer(), u16le(sid)], REXFUN_VAULT_PROGRAM_ID)[0];
export const positionPda = (subscription: PublicKey, mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from('pos'), subscription.toBuffer(), mint.toBuffer()], REXFUN_VAULT_PROGRAM_ID)[0];
export const referralPda = (referrer: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from('ref'), referrer.toBuffer()], REXFUN_VAULT_PROGRAM_ID)[0];
export const poolPda = (mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from('pool'), mint.toBuffer()], TEST_AMM_PROGRAM_ID)[0];

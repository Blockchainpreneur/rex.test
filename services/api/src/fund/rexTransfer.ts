// PRD-MAINNET §1.4/§4.3 — REX delivery instructions (token-2022).
// The REX mint lives under TOKEN-2022 (verified live against the pool vault
// 2026-08-05), so the classic spl-token helpers do NOT apply: ATA derivation
// and TransferChecked must target the 2022 program id. Hand-built like the
// rest of this repo's ix builders (anchorIx.ts) — layouts are the standard
// SPL wire formats.
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_2022 } from './pumpswap.js';
import { REX_DECIMALS } from './types.js';

export const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const TOKEN_2022 = new PublicKey(TOKEN_PROGRAM_2022);

/** Associated token address for a token-2022 mint. */
export function ata2022(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_2022.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM_ID,
  )[0];
}

/** CreateIdempotent (discriminator 1): no-op when the ATA already exists —
 *  withdrawals must never fail because the user never held REX before. */
export function createAtaIdempotentIx(
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata2022(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_2022, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/** TransferChecked (ix 12): amount in base units + decimals pinned — the
 *  checked variant so a mint/decimals mismatch fails instead of mis-paying. */
export function transferRexCheckedIx(
  sourceAta: PublicKey,
  mint: PublicKey,
  destAta: PublicKey,
  ownerAuthority: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.alloc(1 + 8 + 1);
  data[0] = 12;
  data.writeBigUInt64LE(amount, 1);
  data[9] = REX_DECIMALS;
  return new TransactionInstruction({
    programId: TOKEN_2022,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: ownerAuthority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

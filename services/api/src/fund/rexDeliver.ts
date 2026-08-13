// PRD-MAINNET §4.3 — deliver REX base units from the platform vault to a
// user's wallet (token-2022). Pure tx assembly is separated from send so it
// is unit-testable; the send wrapper signs with the rex-vault key.
import { confirmSig } from './confirm.js';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { REX_MINT_MAINNET } from './types.js';
import { ata2022, createAtaIdempotentIx, transferRexCheckedIx } from './rexTransfer.js';

/** The instruction list for one delivery: idempotently ensure the user's REX
 *  ATA exists, then TransferChecked from the vault's ATA. Payer/authority =
 *  the vault. */
export function rexDeliveryIxs(
  vault: PublicKey,
  userWallet: PublicKey,
  units: bigint,
  mint: PublicKey = new PublicKey(REX_MINT_MAINNET),
): TransactionInstruction[] {
  if (units <= 0n) throw new Error('rexDelivery: non-positive units');
  const vaultAta = ata2022(vault, mint);
  const userAta = ata2022(userWallet, mint);
  return [
    createAtaIdempotentIx(vault, userWallet, mint),
    transferRexCheckedIx(vaultAta, mint, userAta, vault, units),
  ];
}

/** Sign + send + confirm a REX delivery; returns the signature. */
export async function deliverRex(
  conn: Connection,
  vault: Keypair,
  userWallet: string,
  units: bigint,
  mint: PublicKey = new PublicKey(REX_MINT_MAINNET),
  /** Send-only endpoint (propagation-reliable); reads/confirms stay on `conn`. */
  sendConn: Connection = conn,
): Promise<string> {
  const ixs = rexDeliveryIxs(vault.publicKey, new PublicKey(userWallet), units, mint);
  const tx = new Transaction().add(...ixs);
  // Blockhash + send + confirm all on sendConn (one endpoint owns the tx
  // lifecycle) — see sweep.ts for why splitting across RPCs breaks it.
  const bh = await sendConn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = vault.publicKey;
  tx.sign(vault);
  const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'rexDelivery');
  return sig;
}

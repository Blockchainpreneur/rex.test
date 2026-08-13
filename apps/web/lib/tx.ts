'use client';

// prepare → sign → send → confirm. Server composes the transaction (never holds
// user keys); the wallet signs exactly once per flow (§6.6 one-signature rule).

import {
  Connection,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js';
import type { PrepareKind } from '@rexfun/shared';
import { prepareTx } from './api';

type AnyTx = Transaction | VersionedTransaction;

export interface SignerLike {
  signTransaction: <T extends AnyTx>(tx: T) => Promise<T>;
}

function deserialize(txBase64: string): AnyTx {
  const bytes = Uint8Array.from(atob(txBase64), (c) => c.charCodeAt(0));
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return Transaction.from(bytes);
  }
}

/** Surface the on-chain program's own message ("allocations exceed free
 *  SOL") instead of the raw simulation blob — sheets render e.message. */
function friendlyChainError(e: unknown): Error {
  const logs = (e as { logs?: string[] }).logs ?? [];
  const line = logs.find((l) => l.includes('Error Message:'));
  if (line) return new Error(line.split('Error Message:')[1]!.trim());
  return e instanceof Error ? e : new Error('transaction failed');
}

export async function prepareSignSend(
  connection: Connection,
  wallet: SignerLike,
  kind: PrepareKind,
  owner: string,
  params: Record<string, unknown> = {},
): Promise<string> {
  const prepared = await prepareTx(kind, owner, params);
  const tx = deserialize(prepared.txBase64);
  const signed = await wallet.signTransaction(tx);
  const raw = signed.serialize();
  const signature = await connection
    .sendRawTransaction(raw as Uint8Array, {
      skipPreflight: false,
      maxRetries: 3,
    })
    .catch((e: unknown) => {
      throw friendlyChainError(e);
    });
  await connection.confirmTransaction(
    {
      signature,
      blockhash: prepared.blockhash,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
    },
    'confirmed',
  );
  return signature;
}

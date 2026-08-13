// PRD-MAINNET §1.3/§1.4 — live leg of the TWAP executor: sign the Jupiter
// swap tx with the platform wallet, send, confirm, and account the EXECUTED
// output from the transaction meta's token-balance delta (never the quote's
// estimate — the estimate is a plan, the delta is what actually landed and
// what the unit ledger must reflect).
import { confirmSig } from './confirm.js';
import {
  Connection,
  Keypair,
  VersionedTransaction,
} from '@solana/web3.js';
import { USDC_SOL_MINT } from './types.js';
import { SOL_MINT } from './watcher.js';
import type { JupiterClient } from './jupiter.js';

interface TokenBalanceLike {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}

export interface SwapMetaLike {
  err: unknown;
  preTokenBalances?: TokenBalanceLike[] | null;
  postTokenBalances?: TokenBalanceLike[] | null;
}

/** Executed output units: Σ positive deltas of `mint` token accounts owned by
 *  `owner` in the swap tx. Throws if the tx failed or nothing landed — a
 *  zero-delta "success" must never credit the ledger. */
export function outUnitsFromMeta(meta: SwapMetaLike, owner: string, mint: string): bigint {
  if (meta.err) throw new Error(`swap failed on-chain: ${JSON.stringify(meta.err)}`);
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  let delta = 0n;
  for (const p of post) {
    if (p.mint !== mint || p.owner !== owner) continue;
    const before = pre.find((q) => q.accountIndex === p.accountIndex);
    delta += BigInt(p.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? '0');
  }
  if (delta <= 0n) throw new Error('swap landed but output delta ≤ 0 — refusing to credit');
  return delta;
}

/** Sign, send, confirm, and account one Jupiter swap. */
export async function signSendAndAccount(
  conn: Connection,
  signer: Keypair,
  swapTransactionB64: string,
  outMint: string,
  /** Send-only endpoint (propagation-reliable); reads/confirms stay on `conn`. */
  sendConn: Connection = conn,
  /** Fires with the sig the instant it is BROADCAST — before confirm. Persist
   *  it so a crash during confirm can VERIFY the swap on-chain instead of
   *  blindly re-swapping (the SOL→USDC analogue of the burn's `burn_sent`). */
  onSent?: (sig: string) => void,
): Promise<{ sig: string; outUnits: bigint }> {
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransactionB64, 'base64'));
  tx.sign([signer]);
  // skipPreflight — Jupiter's own recommendation for swap sends, and it avoids
  // the 'confirmed'-blockhash vs 'finalized'-connection preflight rejection.
  // confirmSig polling surfaces any real on-chain failure via st.err.
  const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  onSent?.(sig);
  // Confirm + read meta on the SAME endpoint the tx was broadcast to; a
  // read-RPC that runs ahead of the send-RPC false-expires the confirm and may
  // not serve the tx's meta (it never indexed the send-RPC's broadcast).
  const bh = await sendConn.getLatestBlockhash('confirmed');
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'swap');
  const full = await sendConn.getTransaction(sig, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0,
  });
  if (!full?.meta) throw new Error(`swap ${sig}: meta unavailable`);
  const outUnits = outUnitsFromMeta(
    full.meta as SwapMetaLike,
    signer.publicKey.toBase58(),
    outMint,
  );
  return { sig, outUnits };
}

/** PRD-MAINNET §2.1 — the trade leg's on-Solana conversion: swap `lamportsIn`
 *  of the ops wallet's SOL into USDC-SPL before the CCTP burn. USDC/SOL is a
 *  deep pool, so this is a SINGLE Jupiter swap (no TWAP tranching like the REX
 *  leg — that thin pool needs it, this one doesn't). Output USDC base units are
 *  read from the executed tx meta, never the quote. A USDC deposit skips this
 *  entirely (it is already USDC and only needs the CCTP burn). */
/** §2.5 v2 — tiny reverse swap: USDC → native SOL, used ONLY to restore the
 *  ops wallet's SOL float when a DLN gas order needs its flat SOL protocol fee
 *  (fixFee ~0.015 SOL) and the wallet is short. Same deep pool, single swap. */
export async function swapUsdcToSol(
  conn: Connection,
  signer: Keypair,
  jupiter: JupiterClient,
  usdcUnitsIn: bigint,
  slippageBps = 50,
  sendConn: Connection = conn,
): Promise<{ sig: string; lamportsOut: bigint }> {
  if (usdcUnitsIn <= 0n) throw new Error('swapUsdcToSol: non-positive units');
  const quote = await jupiter.quote({
    inputMint: USDC_SOL_MINT,
    outputMint: SOL_MINT,
    amountRaw: usdcUnitsIn,
    slippageBps,
  });
  const tx = await jupiter.swapTx(quote, signer.publicKey.toBase58());
  const txv = VersionedTransaction.deserialize(Buffer.from(tx.swapTransaction, 'base64'));
  txv.sign([signer]);
  const sig = await sendConn.sendRawTransaction(txv.serialize(), { maxRetries: 3, skipPreflight: true });
  const bh = await sendConn.getLatestBlockhash('confirmed');
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'swapUsdcToSol');
  const full = await sendConn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (full?.meta?.err) throw new Error(`swapUsdcToSol ${sig} failed on-chain`);
  // Native-SOL output lands as a lamport delta (not a token balance); report
  // the quote's outAmount as the estimate — the CALLER re-reads the live
  // balance before deciding whether the float is now sufficient.
  return { sig, lamportsOut: BigInt(quote.outAmount ?? '0') };
}

export async function swapSolToUsdc(
  conn: Connection,
  signer: Keypair,
  jupiter: JupiterClient,
  lamportsIn: bigint,
  slippageBps = 50,
  /** Send-only endpoint (propagation-reliable); reads/confirms stay on `conn`. */
  sendConn: Connection = conn,
  /** Broadcast-time sig hook (see signSendAndAccount) — persist as `swap_sent`. */
  onSent?: (sig: string) => void,
): Promise<{ sig: string; usdcUnits: bigint }> {
  if (lamportsIn <= 0n) throw new Error('swapSolToUsdc: non-positive lamports');
  const quote = await jupiter.quote({
    inputMint: SOL_MINT,
    outputMint: USDC_SOL_MINT,
    amountRaw: lamportsIn,
    slippageBps,
  });
  const tx = await jupiter.swapTx(quote, signer.publicKey.toBase58());
  const { sig, outUnits } = await signSendAndAccount(
    conn,
    signer,
    tx.swapTransaction,
    USDC_SOL_MINT,
    sendConn,
    onSent,
  );
  return { sig, usdcUnits: outUnits };
}

// PRD-MAINNET §1.1 — sweep a user's HD deposit address into the ops wallet so
// the platform can act on the funds (the REX leg buys REX, the trade leg
// bridges to HL). Deposits land at the deterministic HD address (hd.ts); that
// keypair signs the sweep. Pure ix assembly is separated from send.
//
// Standard SPL/System transfers — no program guessing. The classic USDC-SPL
// program is used for the mainnet USDC mint (Tokenkeg…), NOT token-2022.
import { confirmSig } from './confirm.js';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { USDC_SOL_MINT } from './types.js';
import { TOKEN_PROGRAM_CLASSIC } from './pumpswap.js';
import { ATA_PROGRAM_ID } from './rexTransfer.js';

const TOKEN_CLASSIC = new PublicKey(TOKEN_PROGRAM_CLASSIC);

/** Classic-SPL ATA (USDC is under the classic token program). */
export function ataClassic(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_CLASSIC.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM_ID,
  )[0];
}

/** SystemProgram transfer of `lamports` from the HD address to ops. Caller
 *  computes the amount = balance − rent-exempt-min − fee (never drains below
 *  rent, which would risk the account being purged mid-sweep). */
export function sweepSolIx(from: PublicKey, toOps: PublicKey, lamports: bigint): TransactionInstruction {
  if (lamports <= 0n) throw new Error('sweepSol: non-positive');
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: toOps, lamports });
}

/** SPL Transfer (ix 3) of USDC base units, HD ATA → ops ATA. The ops ATA must
 *  already exist (created once at provisioning). */
export function sweepUsdcIx(
  fromAta: PublicKey,
  toOpsAta: PublicKey,
  hdOwner: PublicKey,
  amount: bigint,
): TransactionInstruction {
  if (amount <= 0n) throw new Error('sweepUsdc: non-positive');
  const data = Buffer.alloc(9);
  data[0] = 3; // Transfer
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN_CLASSIC,
    keys: [
      { pubkey: fromAta, isSigner: false, isWritable: true },
      { pubkey: toOpsAta, isSigner: false, isWritable: true },
      { pubkey: hdOwner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** Rent-exempt minimum for a bare account (fetched once, cached by caller). */
export const BARE_ACCOUNT_RENT_LAMPORTS = 890_880n; // 0-data account, mainnet
const SWEEP_FEE_BUFFER = 10_000n; // leave headroom for the sweep tx fee itself

/** Sweep everything moveable from an HD SOL address to ops. Returns the sig,
 *  or null when the balance is below rent+fee (nothing to move yet). */
export async function sweepSol(
  conn: Connection,
  hd: Keypair,
  opsWallet: PublicKey,
  /** Send-only endpoint (propagation-reliable); reads/confirms stay on `conn`. */
  sendConn: Connection = conn,
): Promise<string | null> {
  // Size from sendConn at 'confirmed' (the endpoint that lands our sends): a
  // 'finalized' read lags ~13s, so a second capture serialized right after the
  // first would still see the pre-first balance and OVER-DRAW (custom 0x1
  // insufficient-lamports). 'confirmed' on the send endpoint reflects the prior
  // capture the moment confirmSig returned.
  const balance = BigInt(await sendConn.getBalance(hd.publicKey, 'confirmed'));
  const movable = balance - BARE_ACCOUNT_RENT_LAMPORTS - SWEEP_FEE_BUFFER;
  if (movable <= 0n) return null;
  const tx = new Transaction().add(sweepSolIx(hd.publicKey, opsWallet, movable));
  // Blockhash + confirm MUST come from the SAME endpoint the tx is broadcast to
  // (sendConn). A blockhash from a read RPC that runs ahead of the send RPC is
  // unrecognized by the latter's leaders (tx never lands), and confirming a
  // send-RPC broadcast against a different read RPC false-expires (that RPC
  // doesn't index the tx in-window). One endpoint owns the whole tx lifecycle.
  const bh = await sendConn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = hd.publicKey;
  tx.sign(hd);
  // skipPreflight: a 'finalized' preflight rejects a 'confirmed' blockhash as
  // BlockhashNotFound (empty-logs sim failure). The tx is valid by construction
  // and confirmSig polling still surfaces any on-chain error via st.err.
  const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'sweepSol');
  return sig;
}

export const USDC_MINT_PK = new PublicKey(USDC_SOL_MINT);

// ---------------------------------------------------------------------------
// §1.1 deposit capture — split the swept SOL 50/50 in ONE transaction: the REX
// half goes to the rex-vault (which then TWAP-buys REX and custodies it), the
// trade half goes to sol-ops (which swaps to USDC → CCTP → HL). Doing both
// transfers atomically means a deposit is never left half-captured (one leg
// funded, the other stranded on the HD address). The HD keypair signs.

/** Reserve left on the rex-vault side so its own fee float is never the thing
 *  that funds the buy; rounding/fees per tranche come from here, not principal.
 *  It MUST cover what a Jupiter swap needs BEYOND the wrapped amount, or the
 *  wrap's SystemProgram transfer fails with "insufficient lamports" (custom 0x1):
 *    • WSOL ATA rent (~0.00204 SOL, created then closed/refunded each swap)
 *    • REX  ATA rent (~0.00204 SOL, first buy only — then it persists)
 *    • base + priority fees, and the vault's own rent-exempt minimum.
 *  0.0002 SOL (the old value) covered none of the ATA rents and stranded every
 *  buy. 0.006 SOL clears both ATAs + fees with margin; env-tunable. The reserve
 *  is NOT spent — it stays in the vault float and funds later deliveries. */
export const REX_LEG_FEE_RESERVE_LAMPORTS = BigInt(
  process.env.FUND_REX_FEE_RESERVE_LAMPORTS ?? '6000000',
); // ~0.006 SOL

export interface DepositSplit {
  /** lamports transferred to the rex-vault (the REX-leg principal). */
  rexLamports: bigint;
  /** lamports transferred to sol-ops (the trade-leg principal). */
  tradeLamports: bigint;
}

/** Pure split of a movable balance into the two legs. FUND_SPLIT of the
 *  movable to REX, remainder to trade (remainder-carries-the-dust so the two
 *  always sum to exactly `movable`). */
export function splitMovable(movable: bigint, fundSplit: number): DepositSplit {
  if (movable <= 0n) throw new Error('splitMovable: non-positive');
  // basis-point split to stay in integer math (FUND_SPLIT is 0.5 in the $11
  // spec but keep it general).
  const bps = BigInt(Math.round(fundSplit * 10_000));
  const rexLamports = (movable * bps) / 10_000n;
  return { rexLamports, tradeLamports: movable - rexLamports };
}

/** The two SystemProgram transfers for one deposit capture (HD → rexVault,
 *  HD → solOps). Pure — caller signs/sends. */
export function captureIxs(
  hd: PublicKey,
  rexVault: PublicKey,
  solOps: PublicKey,
  split: DepositSplit,
): TransactionInstruction[] {
  const ixs: TransactionInstruction[] = [];
  if (split.rexLamports > 0n) ixs.push(sweepSolIx(hd, rexVault, split.rexLamports));
  if (split.tradeLamports > 0n) ixs.push(sweepSolIx(hd, solOps, split.tradeLamports));
  if (ixs.length === 0) throw new Error('captureIxs: nothing to move');
  return ixs;
}

export interface CaptureResult {
  sig: string;
  split: DepositSplit;
}

/** Sweep a SOL deposit off the HD address, split 50/50 into rexVault/solOps in
 *  one signed tx. Returns null when the balance is below rent+fee (nothing has
 *  landed yet). `fundSplit` is FUND_SPLIT (REX fraction). */
export async function captureSolDeposit(
  conn: Connection,
  hd: Keypair,
  rexVault: PublicKey,
  solOps: PublicKey,
  fundSplit: number,
  /** Cap the capture to THIS deposit's lamports (S2): the HD address is reused
   *  per user, so without a cap a second deposit that lands before the first is
   *  captured would be swept under the first row (stranding the second + a §5
   *  cap bypass). Omit to sweep the whole movable balance. */
  maxMovable?: bigint,
  /** Send-only endpoint (propagation-reliable); reads/confirms stay on `conn`. */
  sendConn: Connection = conn,
): Promise<CaptureResult | null> {
  // 'confirmed' on the send endpoint — see sweepSol: a 'finalized' read lags and
  // a serialized second capture would over-draw the just-swept HD (custom 0x1).
  const balance = BigInt(await sendConn.getBalance(hd.publicKey, 'confirmed'));
  let movable = balance - BARE_ACCOUNT_RENT_LAMPORTS - SWEEP_FEE_BUFFER;
  if (maxMovable !== undefined && movable > maxMovable) movable = maxMovable;
  if (movable <= 0n) return null;
  const split = splitMovable(movable, fundSplit);
  const tx = new Transaction().add(...captureIxs(hd.publicKey, rexVault, solOps, split));
  // Blockhash + send + confirm all on sendConn (one endpoint owns the tx
  // lifecycle) — see sweepSol for why splitting them across RPCs breaks landing
  // detection.
  const bh = await sendConn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = hd.publicKey;
  tx.sign(hd);
  const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'captureSolDeposit');
  return { sig, split };
}

// PRD-MAINNET §2.1 — CCTP v2 `deposit_for_burn` on Solana (TokenMessengerMinterV2),
// hand-built from the account list + encoding VERIFIED against Circle's source
// (circlefin/solana-cctp-contracts, deposit_for_burn.rs) on 2026-08-05. Pure
// PDA derivation + instruction assembly is separated from the send wrapper so
// every derived account is unit-assertable.
//
// ⚠️ SAFETY GATE (documented, non-negotiable): before ANY real trade-leg money
// flows through this, run a devnet CCTP integration test that asserts the
// derived account list against the on-chain IDL (`anchor idl fetch` /
// Program.fetchIdl) — a single wrong account silently burns USDC. The $11
// runbook is REX-only and never exercises this path.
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
import { ataClassic } from './sweep.js';
import {
  CCTP_DOMAIN_ARBITRUM,
  CCTP_SOL_MESSAGE_TRANSMITTER,
  CCTP_SOL_TOKEN_MESSENGER,
  CCTP_MIN_FINALITY_STANDARD,
} from './cctp.js';
import { confirmSig } from './confirm.js';

const TMM = new PublicKey(CCTP_SOL_TOKEN_MESSENGER); // TokenMessengerMinterV2
const MT = new PublicKey(CCTP_SOL_MESSAGE_TRANSMITTER); // MessageTransmitterV2
const TOKEN_CLASSIC = new PublicKey(TOKEN_PROGRAM_CLASSIC);
const USDC = new PublicKey(USDC_SOL_MINT);

// Anchor discriminator sha256("global:deposit_for_burn")[0..8] — verified.
const DISC_DEPOSIT_FOR_BURN = Buffer.from([215, 60, 61, 46, 114, 55, 128, 176]);

const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

/** All PDAs `deposit_for_burn` needs. `destDomain` is the DECIMAL ASCII string
 *  in the remote_token_messenger seed (verified: `params.domain.to_string()`). */
export function depositForBurnPdas(destDomain: number = CCTP_DOMAIN_ARBITRUM, owner?: PublicKey) {
  return {
    senderAuthority: pda([Buffer.from('sender_authority')], TMM),
    messageTransmitter: pda([Buffer.from('message_transmitter')], MT),
    tokenMessenger: pda([Buffer.from('token_messenger')], TMM),
    remoteTokenMessenger: pda(
      [Buffer.from('remote_token_messenger'), Buffer.from(String(destDomain))],
      TMM,
    ),
    tokenMinter: pda([Buffer.from('token_minter')], TMM),
    localToken: pda([Buffer.from('local_token'), USDC.toBuffer()], TMM),
    eventAuthority: pda([Buffer.from('__event_authority')], TMM),
    denylist: owner ? pda([Buffer.from('denylist_account'), owner.toBuffer()], TMM) : null,
  };
}

/** Left-pad a 20-byte EVM address with 12 zero bytes → 32-byte Pubkey, per
 *  Circle's own snippet. This is the CCTP `mint_recipient` on the EVM side. */
export function evmAddressToBytes32Pubkey(addressHex: string): PublicKey {
  const hex = addressHex.replace(/^0x/, '').toLowerCase();
  if (hex.length !== 40) throw new Error(`evmAddressToBytes32: expected 20-byte addr, got ${hex.length / 2}`);
  return new PublicKey(Buffer.concat([Buffer.alloc(12), Buffer.from(hex, 'hex')]));
}

/** Borsh-encode DepositForBurnParams (disc + 88 bytes). destination_caller =
 *  PublicKey.default (all-zero) means anyone may call receiveMessage. */
export function encodeDepositForBurnData(p: {
  amount: bigint;
  destinationDomain: number;
  mintRecipient: PublicKey;
  destinationCaller?: PublicKey;
  maxFee: bigint;
  minFinalityThreshold?: number;
}): Buffer {
  const body = Buffer.alloc(88);
  let o = 0;
  body.writeBigUInt64LE(p.amount, o); o += 8;
  body.writeUInt32LE(p.destinationDomain, o); o += 4;
  p.mintRecipient.toBuffer().copy(body, o); o += 32;
  (p.destinationCaller ?? PublicKey.default).toBuffer().copy(body, o); o += 32;
  body.writeBigUInt64LE(p.maxFee, o); o += 8;
  body.writeUInt32LE(p.minFinalityThreshold ?? CCTP_MIN_FINALITY_STANDARD, o); o += 4;
  return Buffer.concat([DISC_DEPOSIT_FOR_BURN, body]);
}

export interface BurnParams {
  owner: PublicKey; // solOps — owns the burn USDC token account, signs
  amount: bigint; // USDC base units to burn
  recipientEvm: string; // 0x… Arbitrum address that receives the minted USDC
  messageSentEvent: PublicKey; // fresh keypair pubkey (co-signer), stores the event
  maxFee?: bigint; // burn-token units; caps feeExecuted on the destination
  destinationDomain?: number; // 3 = Arbitrum
}

/** The 18-account `deposit_for_burn` instruction (event_cpi appends
 *  event_authority + program). Order is EXACTLY the source struct order. */
export function depositForBurnIx(p: BurnParams): TransactionInstruction {
  if (p.amount <= 0n) throw new Error('depositForBurn: non-positive amount');
  const destDomain = p.destinationDomain ?? CCTP_DOMAIN_ARBITRUM;
  const d = depositForBurnPdas(destDomain, p.owner);
  const burnTokenAccount = ataClassic(p.owner, USDC);
  const data = encodeDepositForBurnData({
    amount: p.amount,
    destinationDomain: destDomain,
    mintRecipient: evmAddressToBytes32Pubkey(p.recipientEvm),
    maxFee: p.maxFee ?? 0n,
  });
  const key = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
  return new TransactionInstruction({
    programId: TMM,
    keys: [
      key(p.owner, true, false), // 1 owner
      key(p.owner, true, true), // 2 event_rent_payer
      key(d.senderAuthority, false, false), // 3
      key(burnTokenAccount, false, true), // 4 burn_token_account
      key(d.denylist!, false, false), // 5 denylist_account
      key(d.messageTransmitter, false, true), // 6
      key(d.tokenMessenger, false, false), // 7
      key(d.remoteTokenMessenger, false, false), // 8
      key(d.tokenMinter, false, false), // 9
      key(d.localToken, false, true), // 10
      key(USDC, false, true), // 11 burn_token_mint
      key(p.messageSentEvent, true, true), // 12 message_sent_event_data (fresh signer)
      key(MT, false, false), // 13 message_transmitter_program
      key(TMM, false, false), // 14 token_messenger_minter_program
      key(TOKEN_CLASSIC, false, false), // 15 token_program
      key(SystemProgram.programId, false, false), // 16 system_program
      key(d.eventAuthority, false, false), // 17 event_authority (event_cpi)
      key(TMM, false, false), // 18 program (event_cpi)
    ],
    data,
  });
}

// --- return leg: receive_message on Solana (mint USDC back) -----------------
// The inverse of the burn: submit the Arbitrum burn's message+attestation to
// MessageTransmitterV2, which CPIs into TokenMessengerMinterV2 to mint USDC to
// the recipient ATA. 20 accounts (9 fixed + 11 remaining, verified vs source).
//
// fee_recipient_token_account is the ATA of token_messenger.fee_recipient — a
// field inside the on-chain TokenMessenger account. Rather than GUESS its byte
// offset (a wrong account burns funds), it is INJECTED here and resolved once,
// operationally, via `anchor idl fetch` + reading the account (config env). The
// pure assembly below is therefore correct-by-construction and unit-testable.

const DISC_RECEIVE_MESSAGE = Buffer.from([38, 144, 127, 225, 31, 225, 238, 25]);
const ARB_DOMAIN_STR = String(CCTP_DOMAIN_ARBITRUM); // source domain, decimal ASCII

/** Borsh: two Vec<u8> (each u32-LE length prefix + bytes) after the disc. */
export function encodeReceiveMessageData(messageHex: string, attestationHex: string): Buffer {
  const msg = Buffer.from(messageHex.replace(/^0x/, ''), 'hex');
  const att = Buffer.from(attestationHex.replace(/^0x/, ''), 'hex');
  const lenMsg = Buffer.alloc(4);
  lenMsg.writeUInt32LE(msg.length, 0);
  const lenAtt = Buffer.alloc(4);
  lenAtt.writeUInt32LE(att.length, 0);
  return Buffer.concat([DISC_RECEIVE_MESSAGE, lenMsg, msg, lenAtt, att]);
}

/** The v2 message nonce is bytes 12..44 of the message (used_nonce PDA seed). */
export function nonceFromMessage(messageHex: string): Buffer {
  const msg = Buffer.from(messageHex.replace(/^0x/, ''), 'hex');
  if (msg.length < 44) throw new Error('receiveMessage: message too short for nonce');
  return msg.subarray(12, 44);
}

export interface ReceiveMessageAccounts {
  /** sol_ops — payer + caller (destination_caller was zero ⇒ anyone). */
  caller: PublicKey;
  /** The recipient USDC ATA (mint_recipient from the burn) — sol_ops's ATA. */
  recipientAta: PublicKey;
  /** ATA of token_messenger.fee_recipient for USDC — injected (see header). */
  feeRecipientAta: PublicKey;
  /** Left-padded 32-byte Arbitrum USDC address (token_pair seed). */
  remoteUsdcBytes32: Buffer;
}

/** Assemble receive_message (20 accounts, exact source order). Pure. */
export function receiveMessageIx(
  messageHex: string,
  attestationHex: string,
  a: ReceiveMessageAccounts,
): TransactionInstruction {
  const nonce = nonceFromMessage(messageHex);
  const authorityPda = pda([Buffer.from('message_transmitter_authority'), TMM.toBuffer()], MT);
  const messageTransmitter = pda([Buffer.from('message_transmitter')], MT);
  const usedNonce = pda([Buffer.from('used_nonce'), nonce], MT);
  const mtEventAuthority = pda([Buffer.from('__event_authority')], MT);
  const tokenMessenger = pda([Buffer.from('token_messenger')], TMM);
  const remoteTokenMessenger = pda([Buffer.from('remote_token_messenger'), Buffer.from(ARB_DOMAIN_STR)], TMM);
  const tokenMinter = pda([Buffer.from('token_minter')], TMM);
  const localToken = pda([Buffer.from('local_token'), USDC.toBuffer()], TMM);
  const tokenPair = pda([Buffer.from('token_pair'), Buffer.from(ARB_DOMAIN_STR), a.remoteUsdcBytes32], TMM);
  const custody = pda([Buffer.from('custody'), USDC.toBuffer()], TMM);
  const tmmEventAuthority = pda([Buffer.from('__event_authority')], TMM);
  const key = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
  return new TransactionInstruction({
    programId: MT,
    keys: [
      // fixed (9)
      key(a.caller, true, true), // 1 payer
      key(a.caller, true, false), // 2 caller
      key(authorityPda, false, false), // 3
      key(messageTransmitter, false, false), // 4
      key(usedNonce, false, true), // 5 used_nonce
      key(TMM, false, false), // 6 receiver
      key(SystemProgram.programId, false, false), // 7 system_program
      key(mtEventAuthority, false, false), // 8 event_authority (MT)
      key(MT, false, false), // 9 program (MT)
      // remaining (11) → CPI to TokenMessengerMinterV2
      key(tokenMessenger, false, false), // 10
      key(remoteTokenMessenger, false, false), // 11
      key(tokenMinter, false, true), // 12
      key(localToken, false, true), // 13
      key(tokenPair, false, false), // 14
      key(a.feeRecipientAta, false, true), // 15 fee_recipient_token_account
      key(a.recipientAta, false, true), // 16 recipient_token_account
      key(custody, false, true), // 17 custody_token_account
      key(TOKEN_CLASSIC, false, false), // 18 token_program
      key(tmmEventAuthority, false, false), // 19 event_authority (TMM)
      key(TMM, false, false), // 20 program (TMM)
    ],
    data: encodeReceiveMessageData(messageHex, attestationHex),
  });
}

/** Sign+send+confirm the burn; returns the tx signature (feed to iris
 *  attestation polling). The fresh event keypair co-signs. */
export async function burnUsdcToArbitrum(
  conn: Connection,
  owner: Keypair,
  amount: bigint,
  recipientEvm: string,
  maxFee: bigint = 0n,
  /** Propagation-reliable send endpoint; broadcast + confirm BOTH go here
   *  (a read-RPC can accept a send and never propagate it — .env note). */
  sendConn: Connection = conn,
  /** Called with the signature the moment the tx is BROADCAST (before confirm)
   *  — persist it: a confirm that times out on a landed burn otherwise loses
   *  the only key the attestation step can resume from (live 2026-08-11). */
  onSent?: (sig: string) => void,
): Promise<{ sig: string; eventAccount: string }> {
  const event = Keypair.generate();
  const ix = depositForBurnIx({
    owner: owner.publicKey,
    amount,
    recipientEvm,
    messageSentEvent: event.publicKey,
    maxFee,
  });
  const tx = new Transaction().add(ix);
  const bh = await sendConn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = owner.publicKey;
  tx.sign(owner, event);
  // skipPreflight — a 'confirmed' blockhash on a 'finalized'-commitment
  // connection ALWAYS fails preflight simulation ("Blockhash not found",
  // observed live 2026-08-11 blocking a real burn); and confirm via HTTP
  // polling — public RPCs don't serve the WS signatureSubscribe that
  // confirmTransaction() needs (see confirm.ts). confirmSig also surfaces a
  // landed-but-failed burn via st.err.
  const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
  onSent?.(sig);
  await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'cctpBurn');
  return { sig, eventAccount: event.publicKey.toBase58() };
}

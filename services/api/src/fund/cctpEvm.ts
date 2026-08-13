// PRD-MAINNET §4.2 return path — CCTP v2 `depositForBurn` on ARBITRUM
// (TokenMessengerV2), the inverse of cctpSolana.ts. Burns USDC on Arbitrum to
// mint it back on Solana. Pure calldata (viem) is separated from send.
//
// ⚠️ Same SAFETY GATE as cctpSolana.ts: the destination (Solana) mint_recipient
// MUST be an EXISTING SPL USDC token account (the ATA) before receiveMessage,
// and a wrong address burns USDC irrecoverably. Certify on devnet before real
// trade-leg money. The $11 REX-only runbook never touches this.
import { encodeFunctionData, type Hex } from 'viem';
import { PublicKey } from '@solana/web3.js';
import { USDC_ARB } from './types.js';
import { CCTP_DOMAIN_SOLANA, CCTP_ARB_TOKEN_MESSENGER, CCTP_MIN_FINALITY_STANDARD } from './cctp.js';

const DEPOSIT_FOR_BURN_ABI = [
  {
    type: 'function',
    name: 'depositForBurn',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amount', type: 'uint256' },
      { name: 'destinationDomain', type: 'uint32' },
      { name: 'mintRecipient', type: 'bytes32' },
      { name: 'burnToken', type: 'address' },
      { name: 'destinationCaller', type: 'bytes32' },
      { name: 'maxFee', type: 'uint256' },
      { name: 'minFinalityThreshold', type: 'uint32' },
    ],
    outputs: [],
  },
] as const;

const ZERO_BYTES32 = `0x${'00'.repeat(32)}` as Hex;

/** A Solana pubkey (base58) → the raw 32-byte value as bytes32, for CCTP's
 *  `mintRecipient`/`destinationCaller` on the EVM side. The recipient MUST be
 *  the Solana USDC TOKEN ACCOUNT (ATA), not the wallet. */
export function solanaAddressToBytes32(base58Addr: string): Hex {
  const bytes = new PublicKey(base58Addr).toBytes(); // always 32 bytes
  return `0x${Buffer.from(bytes).toString('hex')}` as Hex;
}

/** Pure calldata for Arbitrum TokenMessengerV2.depositForBurn → Solana. */
export function depositForBurnToSolanaCalldata(p: {
  amount: bigint;
  recipientSolanaAta: string; // base58 SPL USDC token account on Solana
  maxFee?: bigint;
}): Hex {
  if (p.amount <= 0n) throw new Error('depositForBurnToSolana: non-positive amount');
  return encodeFunctionData({
    abi: DEPOSIT_FOR_BURN_ABI,
    functionName: 'depositForBurn',
    args: [
      p.amount,
      CCTP_DOMAIN_SOLANA,
      solanaAddressToBytes32(p.recipientSolanaAta),
      USDC_ARB as Hex,
      ZERO_BYTES32, // destinationCaller = anyone may call receive_message
      p.maxFee ?? 0n,
      CCTP_MIN_FINALITY_STANDARD,
    ],
  });
}

export interface ArbSender {
  address: Hex;
  sendTx(to: Hex, data: Hex): Promise<Hex>;
  waitForReceipt(hash: Hex): Promise<{ status: 'success' | 'reverted' }>;
}

/** Burn `amount` USDC on Arbitrum for delivery to a Solana USDC ATA. Returns
 *  the Arbitrum burn tx hash (feed to iris attestation on domain 3). */
export async function burnUsdcToSolana(
  arb: ArbSender,
  amount: bigint,
  recipientSolanaAta: string,
  maxFee: bigint = 0n,
): Promise<Hex> {
  const data = depositForBurnToSolanaCalldata({ amount, recipientSolanaAta, maxFee });
  const hash = await arb.sendTx(CCTP_ARB_TOKEN_MESSENGER as Hex, data);
  const receipt = await arb.waitForReceipt(hash);
  if (receipt.status !== 'success') throw new Error(`cctp arb burn reverted: ${hash}`);
  return hash;
}

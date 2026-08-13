// PRD-MAINNET §2.1 — Arbitrum leg: CCTP receiveMessage (mint) + native-USDC
// transfer to the Hyperliquid Bridge2. Calldata builders are PURE (tested);
// the send wrappers use viem against the public Arbitrum RPC.
//
// HL Bridge2 address read from the OFFICIAL Hyperliquid docs 2026-08-05
// (spec §2.1: never hardcoded from another source). Deposits are a plain
// native-USDC transfer and are credited to the SENDER — therefore the
// Arbitrum ops wallet address IS the HL master account. Sub-5-USDC deposits
// are unrecoverable at the bridge: the §2.2 buffer rule guards upstream.
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { USDC_ARB } from './types.js';
import { CCTP_ARB_MESSAGE_TRANSMITTER } from './cctp.js';

export const HL_BRIDGE2_ARBITRUM = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';
// Public Arbitrum RPC default; override with a dedicated endpoint via
// ARB_RPC_URL (the public one throttles under real load — audit M9).
export const ARB_RPC_URL_DEFAULT = 'https://arb1.arbitrum.io/rpc';
export const ARB_RPC_URL = process.env.ARB_RPC_URL ?? ARB_RPC_URL_DEFAULT;

const RECEIVE_MESSAGE_ABI = [
  {
    type: 'function',
    name: 'receiveMessage',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'message', type: 'bytes' },
      { name: 'attestation', type: 'bytes' },
    ],
    outputs: [{ name: 'success', type: 'bool' }],
  },
] as const;

const ERC20_ABI = [
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

/** Pure calldata: MessageTransmitterV2.receiveMessage(message, attestation). */
export function receiveMessageCalldata(message: Hex, attestation: Hex): Hex {
  return encodeFunctionData({
    abi: RECEIVE_MESSAGE_ABI,
    functionName: 'receiveMessage',
    args: [message, attestation],
  });
}

/** Pure calldata: USDC.transfer(to, amount) — the HL Bridge2 deposit. */
export function usdcTransferCalldata(to: Hex, amountBaseUnits: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [to, amountBaseUnits] });
}

export interface ArbClients {
  address: Hex;
  sendTx(to: Hex, data: Hex): Promise<Hex>;
  usdcBalance(owner: Hex): Promise<bigint>;
  /** Native ETH balance (wei) — used to preflight Arbitrum gas before an
   *  irreversible CCTP burn commits USDC that a gasless wallet can't mint. */
  ethBalance(owner: Hex): Promise<bigint>;
  waitForReceipt(hash: Hex): Promise<{ status: 'success' | 'reverted' }>;
}

/** Live viem clients over the ops key. Key material comes from
 *  .keys/mainnet/arb_ops.json via config.ts loaders — never logged. */
export function arbClients(privateKey: Hex, rpcUrl: string = ARB_RPC_URL): ArbClients {
  const account = privateKeyToAccount(privateKey);
  const pub = createPublicClient({ chain: arbitrum, transport: http(rpcUrl) });
  const wallet = createWalletClient({ account, chain: arbitrum, transport: http(rpcUrl) });
  return {
    address: account.address,
    async sendTx(to, data) {
      return wallet.sendTransaction({ to, data, account, chain: arbitrum });
    },
    async usdcBalance(owner) {
      return (await pub.readContract({
        address: USDC_ARB as Hex,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [owner],
      })) as bigint;
    },
    async ethBalance(owner) {
      return pub.getBalance({ address: owner });
    },
    async waitForReceipt(hash) {
      const r = await pub.waitForTransactionReceipt({ hash });
      return { status: r.status };
    },
  };
}

/** Minimum arb_ops native-ETH (wei) to cover an Arbitrum CCTP mint + the
 *  Bridge2 USDC transfer. Default 0.0005 ETH — Arbitrum gas is cheap but a
 *  gasless wallet strands minted USDC (audit M8). Override: FUND_ARB_MIN_GAS_WEI. */
export const ARB_MIN_GAS_WEI = (() => {
  const raw = process.env.FUND_ARB_MIN_GAS_WEI;
  return raw && /^\d+$/.test(raw) ? BigInt(raw) : 500_000_000_000_000n; // 5e14
})();

/** Preflight: throw BEFORE the irreversible Solana burn if arb_ops can't cover
 *  Arbitrum gas — so USDC is never committed to a bridge whose mint would fail. */
export async function ensureArbGas(
  clients: ArbClients,
  minWei: bigint = ARB_MIN_GAS_WEI,
): Promise<void> {
  const bal = await clients.ethBalance(clients.address);
  if (bal < minWei) {
    throw new Error(
      `arb_ops gas too low: ${bal} wei < ${minWei} wei required — refusing to burn USDC that could not be minted on Arbitrum`,
    );
  }
}

/** CCTP mint on Arbitrum: submit message+attestation, require success. */
export async function mintOnArbitrum(
  clients: ArbClients,
  message: Hex,
  attestation: Hex,
): Promise<Hex> {
  const hash = await clients.sendTx(
    CCTP_ARB_MESSAGE_TRANSMITTER as Hex,
    receiveMessageCalldata(message, attestation),
  );
  const receipt = await clients.waitForReceipt(hash);
  if (receipt.status !== 'success') throw new Error(`cctp mint reverted: ${hash}`);
  return hash;
}

/** HL deposit: plain native-USDC transfer to Bridge2 (≥5 USDC enforced). */
export async function depositToHlBridge(clients: ArbClients, amountBaseUnits: bigint): Promise<Hex> {
  if (amountBaseUnits < 5_000_000n) {
    throw new Error('hl bridge: below 5 USDC minimum — unrecoverable, refusing to send');
  }
  // tx target = the USDC token contract; the bridge is the transfer RECIPIENT.
  const hash = await clients.sendTx(
    USDC_ARB as Hex,
    usdcTransferCalldata(HL_BRIDGE2_ARBITRUM as Hex, amountBaseUnits),
  );
  const receipt = await clients.waitForReceipt(hash);
  if (receipt.status !== 'success') throw new Error(`hl bridge deposit reverted: ${hash}`);
  return hash;
}

// §2.5 — AUTONOMOUS Arbitrum-gas self-funding.
//
// The trade leg's Arbitrum steps (CCTP mint + Bridge2 deposit) cost native ETH
// gas on arb_ops. Rather than ever asking a human to top that wallet up, each
// deposit's TRADE HALF carves a small, self-regulating slice that is bridged
// SOL → native-ETH-on-Arbitrum straight to arb_ops via deBridge DLN. Because
// the source is paid in SOL (which sol_ops holds) and the destination is native
// ETH, this ALSO solves the bootstrap chicken-and-egg (the very first mint would
// otherwise need gas the gasless wallet can't have). Verified live 2026-08-11:
// 0.031 SOL → 0.000806 ETH delivered to arb_ops (slippage 0.6%).
//
// Self-regulating: nothing is bridged once arb_ops holds ≥ the target buffer, so
// a full wallet never wastes deposit value on conversions. The slice is capped
// at FUND_GAS_MAX_FRAC of the trade half, so a whale deposit can't over-convert.
// Fail-safe: a failed top-up parks the deposit's trade leg (ensureArbGas is the
// backstop at mint time); the REX half is never touched.
import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';
import { confirmSig } from './confirm.js';
import { USDC_SOL_MINT } from './types.js';
import type { FundStore } from './store.js';

export const DLN_CREATE_TX = 'https://dln.debridge.finance/v1.0/dln/order/create-tx';
export const DLN_SOLANA_CHAIN_ID = '7565164';
export const DLN_ARBITRUM_CHAIN_ID = '42161';
export const DLN_SOL_NATIVE_IN = '11111111111111111111111111111111';
export const DLN_ETH_NATIVE_OUT = '0x0000000000000000000000000000000000000000';

/** Target arb_ops ETH buffer (wei). Default 0.006 ETH ≈ ~12 mint+deposit ops at
 *  ARB_MIN_GAS_WEI (5e14). Override: FUND_GAS_TARGET_WEI. */
export const GAS_TARGET_WEI = (() => {
  const raw = process.env.FUND_GAS_TARGET_WEI;
  return raw && /^\d+$/.test(raw) ? BigInt(raw) : 6_000_000_000_000_000n; // 6e15
})();
/** Max fraction of a deposit's trade half that may be diverted to gas per pass. */
export const GAS_MAX_FRAC = (() => {
  const n = Number(process.env.FUND_GAS_MAX_FRAC ?? '0.05');
  return Number.isFinite(n) && n > 0 && n <= 0.25 ? n : 0.05;
})();

export interface GasTopUpPlan {
  lamports: bigint;
  skip: boolean;
  reason: 'buffer_full' | 'no_route' | 'below_min' | 'topup';
}

/** Pure sizing: given the current buffer, the target, a probe quote's realized
 *  SOL→ETH rate, and the per-deposit cap, decide how many lamports to bridge.
 *  Sized to the SHORTFALL (never the full cap unless needed) so the buffer is
 *  approached without large overshoot; headroom covers fee/slippage variance. */
export function planGasTopUp(o: {
  currentGasWei: bigint;
  targetWei: bigint;
  maxLamports: bigint;
  probeLamportsIn: bigint;
  probeEthOutWei: bigint;
  headroomBps?: number; // default 12000 = 1.2×
  minLamports?: bigint; // below this the bridge's fixed cost dominates — wait for a bigger deposit
}): GasTopUpPlan {
  const headroomBps = BigInt(o.headroomBps ?? 12000);
  const minLamports = o.minLamports ?? 4_000_000n; // 0.004 SOL
  if (o.currentGasWei >= o.targetWei) return { lamports: 0n, skip: true, reason: 'buffer_full' };
  if (o.probeEthOutWei <= 0n || o.probeLamportsIn <= 0n) return { lamports: 0n, skip: true, reason: 'no_route' };
  const shortfallWei = o.targetWei - o.currentGasWei;
  // lamports ≈ shortfallWei × (lamportsIn / ethOutWei) × headroom
  let lamports = (shortfallWei * o.probeLamportsIn) / o.probeEthOutWei;
  lamports = (lamports * headroomBps) / 10000n;
  if (lamports > o.maxLamports) lamports = o.maxLamports;
  if (lamports < minLamports) return { lamports: 0n, skip: true, reason: 'below_min' };
  return { lamports, skip: false, reason: 'topup' };
}

export interface DlnQuote {
  lamportsIn: bigint;
  ethOutWei: bigint;
  txDataHex: string;
  orderId: string;
  /** The tx's REAL source-side spend: deBridge prepends its operating expense
   *  onto the requested input (`prependOperatingExpenses`), so the signed tx
   *  spends MORE than `lamportsIn`. Sizing/balance checks must use this. */
  totalInAmount: bigint;
  /** DLN's flat Solana protocol fee — paid in NATIVE SOL by the sender even on
   *  token-in orders (2026-08-11: an order died on-chain because the wallet
   *  held the USDC but not this fee). Defaults to 0.015 SOL if absent. */
  solFixFeeLamports: bigint;
}

type JsonFetch = (url: string) => Promise<unknown>;
const defaultFetch: JsonFetch = async (url) => {
  const r = await fetch(url);
  return r.json();
};

/** create-tx for `lamportsIn` of `srcToken` (default native SOL; pass the USDC
 *  mint to bridge post-swap USDC) → native ETH to `recipient` (arb_ops).
 *  Returns the realized ETH-out (wei), the REAL total source spend, and the
 *  serialized Solana tx to sign. */
export async function dlnCreateTx(
  args: { lamportsIn: bigint; recipient: `0x${string}`; sender: string; srcToken?: string },
  jsonFetch: JsonFetch = defaultFetch,
): Promise<DlnQuote> {
  const qs = new URLSearchParams({
    srcChainId: DLN_SOLANA_CHAIN_ID,
    srcChainTokenIn: args.srcToken ?? DLN_SOL_NATIVE_IN,
    srcChainTokenInAmount: args.lamportsIn.toString(),
    dstChainId: DLN_ARBITRUM_CHAIN_ID,
    dstChainTokenOut: DLN_ETH_NATIVE_OUT,
    dstChainTokenOutRecipient: args.recipient,
    senderAddress: args.sender,
    srcChainOrderAuthorityAddress: args.sender,
    dstChainOrderAuthorityAddress: args.recipient,
    prependOperatingExpenses: 'true',
  });
  const d = (await jsonFetch(`${DLN_CREATE_TX}?${qs.toString()}`)) as {
    errorId?: string;
    errorMessage?: string;
    estimation?: { dstChainTokenOut?: { amount?: string }; srcChainTokenIn?: { amount?: string } };
    tx?: { data?: string };
    orderId?: string;
  };
  if (d.errorId) throw new Error(`dln: ${d.errorId} ${d.errorMessage ?? ''}`.trim());
  const amount = d.estimation?.dstChainTokenOut?.amount;
  const txDataHex = d.tx?.data;
  if (!amount || !txDataHex) throw new Error('dln: missing estimation/tx in response');
  const totalIn = d.estimation?.srcChainTokenIn?.amount;
  const fixFee = (d as { fixFee?: number | string }).fixFee;
  return {
    lamportsIn: args.lamportsIn,
    ethOutWei: BigInt(amount),
    txDataHex,
    orderId: d.orderId ?? '',
    totalInAmount: totalIn && /^\d+$/.test(totalIn) ? BigInt(totalIn) : args.lamportsIn,
    solFixFeeLamports: fixFee != null && /^\d+$/.test(String(fixFee)) ? BigInt(fixFee) : 15_000_000n,
  };
}

/** Sign the deBridge Solana tx with sol_ops and broadcast on the propagating
 *  connection. Returns the Solana signature. UNCONFIRMED — prefer
 *  sendDlnTxConfirmed on any money path. */
export async function sendDlnTx(conn: Connection, solOps: Keypair, txDataHex: string): Promise<string> {
  const raw = Buffer.from(txDataHex.startsWith('0x') ? txDataHex.slice(2) : txDataHex, 'hex');
  const tx = VersionedTransaction.deserialize(raw);
  tx.sign([solOps]);
  return conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
}

export interface ConfirmedSendPorts {
  getLatestBlockhash(commitment: 'confirmed'): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  sendRaw(bytes: Uint8Array): Promise<string>;
  confirm(sig: string, lastValidBlockHeight: number): Promise<void>;
}

export function connSendPorts(conn: Connection, label: string): ConfirmedSendPorts {
  return {
    getLatestBlockhash: (c) => conn.getLatestBlockhash(c),
    sendRaw: (bytes) => conn.sendRawTransaction(bytes, { skipPreflight: true, maxRetries: 5 }),
    confirm: (sig, h) => confirmSig(conn, sig, h, label),
  };
}

/** CONFIRMED deBridge send with drop-recovery. Each attempt: fresh quote (new
 *  DLN order + tx), OUR OWN recentBlockhash stamped on the message before
 *  signing (so lastValidBlockHeight is known exactly), broadcast, then
 *  confirmSig-poll. A blockhash-expired/never-landed tx is DEFINITIVELY dead —
 *  only then is a retry attempted (never a double-spend). Landed-but-failed or
 *  any non-drop error throws immediately. 2026-08-11: an UNconfirmed variant
 *  marked a dropped tx as done with real money — this exists so that can never
 *  happen again. */
export async function sendDlnTxConfirmed(
  ports: ConfirmedSendPorts,
  solOps: Keypair,
  createTx: () => Promise<DlnQuote>,
  opts: { attempts?: number } = {},
): Promise<{ sig: string; quote: DlnQuote }> {
  const attempts = opts.attempts ?? 3;
  let lastErr: unknown = new Error('dln send: no attempts');
  for (let i = 0; i < attempts; i++) {
    const quote = await createTx();
    const raw = Buffer.from(quote.txDataHex.startsWith('0x') ? quote.txDataHex.slice(2) : quote.txDataHex, 'hex');
    const tx = VersionedTransaction.deserialize(raw);
    const bh = await ports.getLatestBlockhash('confirmed');
    tx.message.recentBlockhash = bh.blockhash;
    tx.sign([solOps]);
    const sig = await ports.sendRaw(tx.serialize());
    try {
      await ports.confirm(sig, bh.lastValidBlockHeight);
      return { sig, quote };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Only a proven-dead tx (blockhash window passed, never landed) may retry.
      if (!/expired|never landed/i.test(msg)) throw e;
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export interface GasBufferDeps {
  conn: Connection; // the propagating (send) connection
  solOps: Keypair;
  ethBalance(owner: `0x${string}`): Promise<bigint>;
  arbAddress: `0x${string}`;
  store: Pick<FundStore, 'getKv' | 'setKv'>;
  targetWei?: bigint;
  maxFrac?: number;
  headroomBps?: number;
  jsonFetch?: JsonFetch;
  /** Optional: after sending, poll arb_ops ETH until it covers the downstream
   *  mint's gas — so the burn's ensureArbGas preflight passes on the FIRST run
   *  (deBridge fills in ~1-2 min; the swap→burn happens in seconds). Best-effort:
   *  a timeout does NOT throw (ensureArbGas is still the backstop). */
  sleep?: (ms: number) => Promise<void>;
  readyWei?: bigint; // gas balance considered "enough for one mint"
  waitTimeoutMs?: number; // default 240_000
  pollMs?: number; // default 8_000
}

/** Orchestrate one gas top-up for a deposit's trade half. Returns the lamports
 *  consumed for gas (to subtract from the trade-leg principal). Idempotent per
 *  txSignature: a `pending` marker is written BEFORE the irreversible send so a
 *  crash-resume never double-bridges — it parks (returns 0) for ops reconcile. */
export async function ensureGasBuffer(
  deps: GasBufferDeps,
  txSignature: string,
  tradeLamports: bigint,
): Promise<bigint> {
  const KEY = `gas_topup:${txSignature}`;
  const seen = deps.store.getKv(KEY);
  if (seen && !seen.startsWith('failed:')) {
    if (seen.startsWith('pending')) return 0n; // unknown-outcome send — do NOT re-bridge
    const [lam] = seen.split(':');
    return BigInt(lam || '0');
  }
  const targetWei = deps.targetWei ?? GAS_TARGET_WEI;
  const current = await deps.ethBalance(deps.arbAddress);
  if (current >= targetWei) {
    deps.store.setKv(KEY, '0:buffer_full');
    return 0n;
  }
  const maxFrac = deps.maxFrac ?? GAS_MAX_FRAC;
  const maxLamports = BigInt(Math.floor(Number(tradeLamports) * maxFrac));
  if (maxLamports <= 0n) {
    deps.store.setKv(KEY, '0:no_slice');
    return 0n;
  }
  const sender = deps.solOps.publicKey.toBase58();
  // probe at the cap to learn the realized rate at a representative size
  const probe = await dlnCreateTx({ lamportsIn: maxLamports, recipient: deps.arbAddress, sender }, deps.jsonFetch);
  const plan = planGasTopUp({
    currentGasWei: current,
    targetWei,
    maxLamports,
    probeLamportsIn: maxLamports,
    probeEthOutWei: probe.ethOutWei,
    headroomBps: deps.headroomBps,
  });
  if (plan.skip) {
    deps.store.setKv(KEY, `0:${plan.reason}`);
    return 0n;
  }
  // The signed tx spends totalInAmount (input + prepended DLN operating
  // expense) — refuse to broadcast a tx the wallet cannot afford (2026-08-11:
  // exactly this dropped a real top-up: 6.26M requested, ~17.7M actual spend).
  const feeMarginLamports = 20_000n;
  const solBalance = BigInt(await deps.conn.getBalance(deps.solOps.publicKey));
  if (solBalance < probe.totalInAmount + feeMarginLamports) {
    deps.store.setKv(KEY, '0:insufficient_sol');
    return 0n;
  }
  // intent marker BEFORE the send — a crash here parks (never re-bridges)
  deps.store.setKv(KEY, `pending:${plan.lamports}`);
  let sig: string;
  try {
    const sent = await sendDlnTxConfirmed(connSendPorts(deps.conn, 'gasTopUp'), deps.solOps, () =>
      plan.lamports === maxLamports
        ? Promise.resolve(probe)
        : dlnCreateTx({ lamportsIn: plan.lamports, recipient: deps.arbAddress, sender }, deps.jsonFetch),
    );
    sig = sent.sig;
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    // PROVEN-dead (expired/never landed) or landed-but-failed (moves no funds):
    // safe to retry on a later pass — record as failed, never as done. Anything
    // else (e.g. confirm timeout) is UNKNOWN-outcome: leave the pending marker
    // so no pass ever double-bridges; ops reconciles from the audit trail.
    if (/expired|never landed|failed/i.test(msg)) {
      deps.store.setKv(KEY, `failed:${msg.slice(0, 120)}`);
    }
    return 0n;
  }
  deps.store.setKv(KEY, `${plan.lamports}:${sig}`);

  // Best-effort: wait for the native ETH to land so the downstream burn's
  // ensureArbGas preflight passes on the first run. Never throws on timeout.
  if (deps.sleep) {
    const readyWei = deps.readyWei ?? 500_000_000_000_000n; // 5e14 ≈ one mint
    const timeoutMs = deps.waitTimeoutMs ?? 240_000;
    const pollMs = deps.pollMs ?? 8_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await deps.ethBalance(deps.arbAddress).catch(() => 0n)) >= readyWei) break;
      if (Date.now() >= deadline) break;
      await deps.sleep(pollMs);
    }
  }
  return plan.lamports;
}

export interface UsdcGasDeps {
  conn: Connection; // the propagating (send) connection
  solOps: Keypair;
  ethBalance(owner: `0x${string}`): Promise<bigint>;
  arbAddress: `0x${string}`;
  store: Pick<FundStore, 'getKv' | 'setKv'>;
  jsonFetch?: JsonFetch;
  ports?: ConfirmedSendPorts; // test seam; defaults to connSendPorts(conn)
  /** Live ops-wallet SOL balance — the DLN flat fee is paid in native SOL. */
  solBalanceLamports(): Promise<bigint>;
  /** Restore the SOL float from the leg's USDC (Jupiter USDC→SOL). Returns the
   *  swap sig; the caller re-reads the live balance after. */
  swapUsdcToSol(usdcUnits: bigint): Promise<string>;
  /** SOL/USD (pyth) — sizes the float swap. */
  solUsd(): Promise<number>;
  /** Gas balance that unlocks the imminent mint+Bridge2 (ARB_MIN_GAS_WEI). */
  readyWei?: bigint;
  /** USDC units that must REMAIN for the burn (HL min 5 USDC + margin). */
  reserveUsdcUnits?: bigint;
  headroomBps?: number; // sizing headroom over readyWei, default 12500 = 1.25×
  sleep?: (ms: number) => Promise<void>;
  waitTimeoutMs?: number;
  pollMs?: number;
}

/** §2.5 v2 — gas slice taken in USDC AFTER the trade leg's swap. The leg holds
 *  USDC-SPL at that point, so bridging USDC → native-ETH-on-Arbitrum via DLN
 *  needs no SOL float and sizes exactly (the DLN flat expense is quoted into
 *  `totalInAmount`). Idempotent per idemKey; sends CONFIRMED; sized so the
 *  remaining USDC never drops below the HL-minimum reserve. Returns the USDC
 *  units consumed (0 = skipped: buffer full / too thin — the burn preflight
 *  stays the fail-safe). */
export async function ensureGasFromUsdc(
  deps: UsdcGasDeps,
  idemKey: string,
  availableUsdcUnits: bigint,
): Promise<bigint> {
  const KEY = `gas_topup_usdc:${idemKey}`;
  const seen = deps.store.getKv(KEY);
  if (seen) {
    if (seen.startsWith('pending')) return 0n; // unknown-outcome send — never re-bridge
    const units = seen.startsWith('failed:') ? 0n : BigInt(seen.split(':')[0] || '0');
    if (units > 0n) return units; // real spend — exactly-once, sticky forever
    // '0:<skip-reason>' and 'failed:' depend on MUTABLE state (balances,
    // quotes, prices) — re-evaluate fresh; everything below is read-only
    // until the pending marker guards the actual send.
  }
  const readyWei = deps.readyWei ?? 500_000_000_000_000n; // 5e14 ≈ one mint+deposit
  const current = await deps.ethBalance(deps.arbAddress);
  if (current >= readyWei) {
    deps.store.setKv(KEY, '0:buffer_full');
    return 0n;
  }
  const reserve = deps.reserveUsdcUnits ?? 5_250_000n; // keep ≥5.25 USDC for the burn (HL min 5)
  const spendable = availableUsdcUnits - reserve;
  if (spendable <= 0n) {
    deps.store.setKv(KEY, '0:below_reserve');
    return 0n;
  }
  const sender = deps.solOps.publicKey.toBase58();
  const headroomBps = BigInt(deps.headroomBps ?? 12500);
  const needWei = ((readyWei - current) * headroomBps) / 10000n;
  const mkQuote = (units: bigint) =>
    dlnCreateTx({ lamportsIn: units, recipient: deps.arbAddress, sender, srcToken: USDC_SOL_MINT }, deps.jsonFetch);
  // Probe, then refine once against the realized rate (the DLN flat expense
  // makes small orders non-linear — a single refinement lands within headroom).
  let ask = spendable < 2_000_000n ? spendable : 2_000_000n;
  let quote = await mkQuote(ask);
  // Resize toward needWei in BOTH directions — every over-bridged cent comes
  // out of the burn's budget, and small deposits live on a razor-thin margin.
  if (quote.ethOutWei < needWei || quote.ethOutWei > (needWei * 13n) / 10n) {
    let scaled = (ask * needWei) / (quote.ethOutWei > 0n ? quote.ethOutWei : 1n);
    if (scaled < 500_000n) scaled = 500_000n;
    ask = scaled > spendable ? spendable : scaled;
    quote = await mkQuote(ask);
  }
  if (quote.ethOutWei < readyWei - current) {
    deps.store.setKv(KEY, '0:route_too_thin'); // even all spendable USDC can't unlock one mint
    return 0n;
  }
  // The DLN order's flat protocol fee is paid in NATIVE SOL by the sender even
  // on a USDC-in order (2026-08-11: 'insufficient lamports … need 17115840' on
  // chain). If the wallet is short, restore the float from the leg's OWN USDC
  // (tiny Jupiter USDC→SOL) — everything stays self-funded, no human ever.
  // + rent/tx-fee margin: the on-chain reject showed exactly fixFee + ~2.1M
  // rent ('need 17115840' vs fixFee 15e6) — 3M covers rent + a few tx fees.
  const solRequired = quote.solFixFeeLamports + 3_000_000n;
  let solFloatUsdc = 0n;
  const solBal = await deps.solBalanceLamports();
  if (solBal < solRequired) {
    const px = await deps.solUsd();
    if (!(px > 0)) {
      deps.store.setKv(KEY, '0:no_sol_price');
      return 0n;
    }
    const shortfall = solRequired - solBal;
    solFloatUsdc = BigInt(Math.ceil((Number(shortfall) / 1e9) * px * 1e6 * 1.25));
    if (quote.totalInAmount + solFloatUsdc > spendable) {
      deps.store.setKv(KEY, '0:route_too_thin'); // gas + SOL float would eat the burn's reserve
      return 0n;
    }
  } else if (quote.totalInAmount > spendable) {
    deps.store.setKv(KEY, '0:route_too_thin'); // real spend (input + DLN expense) over budget
    return 0n;
  }
  deps.store.setKv(KEY, `pending:${quote.totalInAmount + solFloatUsdc}`);
  let sig: string;
  try {
    if (solFloatUsdc > 0n) {
      await deps.swapUsdcToSol(solFloatUsdc);
      // The swap confirms at 'confirmed' but balance reads can lag it — poll
      // until the float lands rather than failing on one stale snapshot.
      let after = 0n;
      for (let i = 0; i < 10; i++) {
        after = await deps.solBalanceLamports();
        if (after >= solRequired) break;
        if (deps.sleep) await deps.sleep(3_000);
        else break;
      }
      if (after < solRequired) throw new Error(`sol float still short after swap: ${after} < ${solRequired}`);
    }
    const sent = await sendDlnTxConfirmed(
      deps.ports ?? connSendPorts(deps.conn, 'gasTopUpUsdc'),
      deps.solOps,
      () => mkQuote(ask),
    );
    sig = sent.sig;
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    if (/expired|never landed|failed|short after swap/i.test(msg)) deps.store.setKv(KEY, `failed:${msg.slice(0, 120)}`);
    return 0n;
  }
  const consumed = quote.totalInAmount + solFloatUsdc; // ALL USDC that left the ATA for gas
  deps.store.setKv(KEY, `${consumed}:${sig}`);
  // Wait for the ETH to land — the burn follows immediately and its preflight
  // must see the gas. Best-effort: a timeout parks via the preflight, not here.
  if (deps.sleep) {
    const timeoutMs = deps.waitTimeoutMs ?? 240_000;
    const pollMs = deps.pollMs ?? 8_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await deps.ethBalance(deps.arbAddress).catch(() => 0n)) >= readyWei) break;
      if (Date.now() >= deadline) break;
      await deps.sleep(pollMs);
    }
  }
  return consumed;
}

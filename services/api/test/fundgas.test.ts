// §2.5 — autonomous Arbitrum-gas self-funding: sizing + idempotency/skip logic.
// The live SOL→ETH bridge itself is verified against deBridge DLN out-of-band;
// here we pin the pure sizing and the crash-safe markers that must NEVER
// double-bridge or over-convert.
import { describe, expect, it } from 'vitest';
import { Keypair, MessageV0, VersionedTransaction } from '@solana/web3.js';
import {
  planGasTopUp,
  ensureGasBuffer,
  ensureGasFromUsdc,
  sendDlnTxConfirmed,
  dlnCreateTx,
  type GasBufferDeps,
  type UsdcGasDeps,
  type ConfirmedSendPorts,
  type DlnQuote,
} from '../src/fund/gasAutoFund.js';

const WEI = 1_000_000_000_000_000n; // 1e15
const RATE_OUT = 800_000_000_000_000n; // probe yields 8e14 wei ETH...
const RATE_IN = 30_000_000n; // ...for 3e7 lamports in

describe('planGasTopUp — self-regulating sizing', () => {
  it('skips when the buffer is already at/above target', () => {
    const p = planGasTopUp({
      currentGasWei: 6n * WEI,
      targetWei: 6n * WEI,
      maxLamports: 500_000_000n,
      probeLamportsIn: RATE_IN,
      probeEthOutWei: RATE_OUT,
    });
    expect(p.skip).toBe(true);
    expect(p.reason).toBe('buffer_full');
    expect(p.lamports).toBe(0n);
  });

  it('sizes to the shortfall (not the whole cap) with headroom', () => {
    // shortfall 6e15 wei; rate 8e14 wei per 3e7 lamports ⇒ 225e6 lamports ×1.2 = 270e6
    const p = planGasTopUp({
      currentGasWei: 0n,
      targetWei: 6n * WEI,
      maxLamports: 500_000_000n,
      probeLamportsIn: RATE_IN,
      probeEthOutWei: RATE_OUT,
    });
    expect(p.skip).toBe(false);
    expect(p.lamports).toBe(270_000_000n);
  });

  it('never exceeds the per-deposit cap', () => {
    const p = planGasTopUp({
      currentGasWei: 0n,
      targetWei: 6n * WEI,
      maxLamports: 100_000_000n, // cap below the 270e6 need
      probeLamportsIn: RATE_IN,
      probeEthOutWei: RATE_OUT,
    });
    expect(p.lamports).toBe(100_000_000n);
  });

  it('skips a dust shortfall below the fixed-cost floor', () => {
    const p = planGasTopUp({
      currentGasWei: 6n * WEI - 100_000_000_000n, // 1e11 wei short
      targetWei: 6n * WEI,
      maxLamports: 500_000_000n,
      probeLamportsIn: RATE_IN,
      probeEthOutWei: RATE_OUT,
    });
    expect(p.skip).toBe(true);
    expect(p.reason).toBe('below_min');
  });

  it('skips when the route has no output', () => {
    const p = planGasTopUp({
      currentGasWei: 0n,
      targetWei: 6n * WEI,
      maxLamports: 500_000_000n,
      probeLamportsIn: RATE_IN,
      probeEthOutWei: 0n,
    });
    expect(p.skip).toBe(true);
    expect(p.reason).toBe('no_route');
  });
});

function mkStore() {
  const kv = new Map<string, string>();
  return {
    kv,
    getKv: (k: string): string | null => kv.get(k) ?? null,
    setKv: (k: string, v: string) => void kv.set(k, v),
  };
}

const baseDeps = (over: Partial<GasBufferDeps>): GasBufferDeps =>
  ({
    conn: {} as never,
    solOps: { publicKey: { toBase58: () => 'SoLoPs1111111111111111111111111111111111111' } } as never,
    ethBalance: async () => 0n,
    arbAddress: '0xD5B9B8caa4F3BE268A69dF4E56f032Ea871a863d',
    store: mkStore(),
    ...over,
  }) as GasBufferDeps;

describe('ensureGasBuffer — crash-safe, self-regulating', () => {
  it('bridges nothing and marks buffer_full when arb_ops is already topped up', async () => {
    let fetched = false;
    const deps = baseDeps({
      ethBalance: async () => 6n * WEI,
      jsonFetch: async () => {
        fetched = true;
        return {};
      },
    });
    const consumed = await ensureGasBuffer(deps, 'sig1', 10_000_000_000n);
    expect(consumed).toBe(0n);
    expect(fetched).toBe(false); // never even quoted — buffer full
    expect(deps.store.getKv('gas_topup:sig1')).toBe('0:buffer_full');
  });

  it('returns 0 without re-bridging when a pending marker exists (crash-resume)', async () => {
    const store = mkStore();
    store.kv.set('gas_topup:sig2', 'pending:270000000');
    let fetched = false;
    const deps = baseDeps({ store, jsonFetch: async () => ((fetched = true), {}) });
    const consumed = await ensureGasBuffer(deps, 'sig2', 10_000_000_000n);
    expect(consumed).toBe(0n);
    expect(fetched).toBe(false); // must NOT re-bridge an unknown-outcome send
  });

  it('replays the recorded lamports from a completed marker', async () => {
    const store = mkStore();
    store.kv.set('gas_topup:sig3', '270000000:5xSolSig');
    const deps = baseDeps({ store });
    const consumed = await ensureGasBuffer(deps, 'sig3', 10_000_000_000n);
    expect(consumed).toBe(270_000_000n);
  });

  it('quotes then skips (no send) when the shortfall is dust', async () => {
    const deps = baseDeps({
      ethBalance: async () => 6n * WEI - 100_000_000_000n, // 1e11 wei short → below_min
      jsonFetch: async () => ({
        estimation: { dstChainTokenOut: { amount: RATE_OUT.toString() } },
        tx: { data: '0xabcd' },
        orderId: '0x1',
      }),
    });
    const consumed = await ensureGasBuffer(deps, 'sig4', 10_000_000_000n);
    expect(consumed).toBe(0n);
    expect(deps.store.getKv('gas_topup:sig4')).toBe('0:below_min');
  });

  it('refuses to broadcast a tx the wallet cannot afford (real spend = input + DLN expense)', async () => {
    // 2026-08-11 real-money regression: the signed DLN tx spends
    // srcChainTokenIn.amount (input + prepended operating expense) — the old
    // code broadcast it with an underfunded wallet and the tx silently dropped.
    const deps = baseDeps({
      conn: { getBalance: async () => 5_000_000 } as never, // 5e6 lamports held
      jsonFetch: async () => ({
        estimation: {
          dstChainTokenOut: { amount: RATE_OUT.toString() },
          srcChainTokenIn: { amount: '17700000' }, // real spend 17.7e6 > held
        },
        tx: { data: '0xabcd' },
        orderId: '0x1',
      }),
    });
    const consumed = await ensureGasBuffer(deps, 'sig5', 10_000_000_000n);
    expect(consumed).toBe(0n);
    expect(deps.store.getKv('gas_topup:sig5')).toBe('0:insufficient_sol');
  });
});

// ---------------------------------------------------------- confirmed sends
function mkSignedTxHex(payer: Keypair): string {
  const msg = MessageV0.compile({
    payerKey: payer.publicKey,
    instructions: [],
    recentBlockhash: '11111111111111111111111111111111',
  });
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('hex');
}

const quoteOf = (hex: string): DlnQuote => ({
  lamportsIn: 1_000_000n,
  ethOutWei: 10n ** 15n,
  txDataHex: hex,
  orderId: '0xoid',
  totalInAmount: 1_000_000n,
  solFixFeeLamports: 15_000_000n,
});

describe('sendDlnTxConfirmed — never marks a dropped tx as sent', () => {
  const payer = Keypair.generate();
  const mkPorts = (confirmPlan: Array<Error | null>) => {
    const sends: string[] = [];
    let call = 0;
    const ports: ConfirmedSendPorts = {
      getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
      sendRaw: async () => {
        const sig = `sig${sends.length + 1}`;
        sends.push(sig);
        return sig;
      },
      confirm: async () => {
        const plan = confirmPlan[call++] ?? null;
        if (plan) throw plan;
      },
    };
    return { ports, sends };
  };

  it('returns the signature when the tx confirms', async () => {
    const { ports, sends } = mkPorts([null]);
    const { sig } = await sendDlnTxConfirmed(ports, payer, async () => quoteOf(mkSignedTxHex(payer)));
    expect(sig).toBe('sig1');
    expect(sends).toHaveLength(1);
  });

  it('re-quotes and re-sends after a PROVEN drop (expired), then succeeds', async () => {
    const { ports, sends } = mkPorts([new Error('gasTopUp sigX expired (blockhash passed, tx never landed)'), null]);
    let quotes = 0;
    const { sig } = await sendDlnTxConfirmed(ports, payer, async () => {
      quotes++;
      return quoteOf(mkSignedTxHex(payer));
    });
    expect(sig).toBe('sig2');
    expect(sends).toHaveLength(2);
    expect(quotes).toBe(2); // fresh DLN order per attempt — never a stale replay
  });

  it('an UNKNOWN-outcome confirm error (timeout) rethrows immediately — no blind resend', async () => {
    const { ports, sends } = mkPorts([new Error('gasTopUp sigX confirm timeout')]);
    await expect(sendDlnTxConfirmed(ports, payer, async () => quoteOf(mkSignedTxHex(payer)))).rejects.toThrow(
      /confirm timeout/,
    );
    expect(sends).toHaveLength(1); // a maybe-landed tx must never race a duplicate
  });

  it('gives up after the attempt budget on persistent drops', async () => {
    const drop = () => new Error('gasTopUp sigX expired (blockhash passed, tx never landed)');
    const { ports, sends } = mkPorts([drop(), drop(), drop()]);
    await expect(sendDlnTxConfirmed(ports, payer, async () => quoteOf(mkSignedTxHex(payer)))).rejects.toThrow(/expired/);
    expect(sends).toHaveLength(3);
  });
});

describe('dlnCreateTx — real-spend parsing', () => {
  it('exposes totalInAmount (input + prepended expense) from the quote', async () => {
    const q = await dlnCreateTx(
      { lamportsIn: 15_000_000n, recipient: '0xD5B9B8caa4F3BE268A69dF4E56f032Ea871a863d', sender: 'S' },
      async () => ({
        estimation: { dstChainTokenOut: { amount: '605169162985751' }, srcChainTokenIn: { amount: '26442129' } },
        tx: { data: '0xabcd' },
        orderId: '0xoid',
      }),
    );
    expect(q.totalInAmount).toBe(26_442_129n); // NOT the 15e6 requested
    expect(q.ethOutWei).toBe(605_169_162_985_751n);
  });
});

// ---------------------------------------------------- USDC-sourced gas slice
describe('ensureGasFromUsdc — post-swap gas slice', () => {
  const payer = Keypair.generate();
  const READY = 500_000_000_000_000n; // 5e14
  const okPorts: ConfirmedSendPorts = {
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
    sendRaw: async () => 'usdcGasSig',
    confirm: async () => undefined,
  };
  const usdcDeps = (over: Partial<UsdcGasDeps>): UsdcGasDeps =>
    ({
      conn: {} as never,
      solOps: payer,
      ethBalance: async () => 0n,
      arbAddress: '0xD5B9B8caa4F3BE268A69dF4E56f032Ea871a863d',
      store: mkStore(),
      ports: okPorts,
      readyWei: READY,
      solBalanceLamports: async () => 30_000_000n, // float already covers the DLN fee
      swapUsdcToSol: async () => 'floatSwapSig',
      solUsd: async () => 76,
      ...over,
    }) as UsdcGasDeps;

  it('skips (buffer_full) when arb_ops already covers one mint', async () => {
    const deps = usdcDeps({ ethBalance: async () => READY });
    expect(await ensureGasFromUsdc(deps, 'd1', 9_000_000n)).toBe(0n);
    expect(deps.store.getKv('gas_topup_usdc:d1')).toBe('0:buffer_full');
  });

  it('never dips into the HL-minimum reserve', async () => {
    const deps = usdcDeps({});
    expect(await ensureGasFromUsdc(deps, 'd2', 5_200_000n)).toBe(0n); // 5.2 < 5.25 reserve
    expect(deps.store.getKv('gas_topup_usdc:d2')).toBe('0:below_reserve');
  });

  it('skips (route_too_thin) when ALL spendable USDC still cannot unlock a mint', async () => {
    const deps = usdcDeps({
      jsonFetch: async () => ({
        estimation: { dstChainTokenOut: { amount: '1000' }, srcChainTokenIn: { amount: '2000000' } }, // dust out
        tx: { data: '0xabcd' },
        orderId: '0xoid',
      }),
    });
    expect(await ensureGasFromUsdc(deps, 'd3', 9_000_000n)).toBe(0n);
    expect(deps.store.getKv('gas_topup_usdc:d3')).toBe('0:route_too_thin');
  });

  it('bridges a CONFIRMED order sized within spendable and records units:sig', async () => {
    const hex = mkSignedTxHex(payer);
    const deps = usdcDeps({
      jsonFetch: async (url) => {
        const amt = new URL(url).searchParams.get('srcChainTokenInAmount')!;
        return {
          estimation: {
            dstChainTokenOut: { amount: (READY * 2n).toString() }, // plenty per quote
            srcChainTokenIn: { amount: amt },
          },
          tx: { data: hex },
          orderId: '0xoid',
        };
      },
    });
    const consumed = await ensureGasFromUsdc(deps, 'd4', 9_072_889n); // the real deposit's USDC
    // mock quotes 2× the need ⇒ the resize-DOWN pass shrinks the ask to fit
    expect(consumed).toBe(1_250_000n);
    expect(9_072_889n - consumed >= 5_250_000n).toBe(true); // burn keeps ≥ HL min + margin
    expect(deps.store.getKv('gas_topup_usdc:d4')).toBe('1250000:usdcGasSig');
  });

  it('restores the SOL float from the leg´s USDC when the DLN flat fee cannot be paid', async () => {
    // 2026-08-11 regression: the DLN order died on-chain — 'insufficient
    // lamports … need 17115840' — because the flat fee is native SOL.
    const hex = mkSignedTxHex(payer);
    let bal = 3_200_000n; // what sol_ops actually held
    const swaps: bigint[] = [];
    const deps = usdcDeps({
      solBalanceLamports: async () => bal,
      swapUsdcToSol: async (units) => {
        swaps.push(units);
        bal = 25_000_000n; // float restored
        return 'floatSwapSig';
      },
      jsonFetch: async (url) => ({
        estimation: {
          dstChainTokenOut: { amount: (READY * 2n).toString() },
          srcChainTokenIn: { amount: new URL(url).searchParams.get('srcChainTokenInAmount')! },
        },
        tx: { data: hex },
        orderId: '0xoid',
        fixFee: 15_000_000,
      }),
    });
    const consumed = await ensureGasFromUsdc(deps, 'd7', 9_072_889n);
    expect(swaps).toHaveLength(1);
    // shortfall = (15e6 fee + 3e6 margin) − 3.2e6 = 14.8e6 lamports @ $76 ×1.25
    const expectFloat = BigInt(Math.ceil((Number(14_800_000n) / 1e9) * 76 * 1e6 * 1.25));
    expect(swaps[0]!).toBe(expectFloat);
    expect(consumed).toBe(1_250_000n + expectFloat); // bridge spend + float spend
    expect(9_072_889n - consumed >= 5_250_000n).toBe(true); // burn STILL clears the reserve
  });

  it('refuses the whole top-up when gas + SOL float would eat the burn reserve', async () => {
    const hex = mkSignedTxHex(payer);
    let swapped = false;
    const deps = usdcDeps({
      solBalanceLamports: async () => 0n, // huge float shortfall
      swapUsdcToSol: async () => ((swapped = true), 'x'),
      jsonFetch: async (url) => ({
        estimation: {
          dstChainTokenOut: { amount: (READY * 2n).toString() },
          srcChainTokenIn: { amount: new URL(url).searchParams.get('srcChainTokenInAmount')! },
        },
        tx: { data: hex },
        orderId: '0xoid',
        fixFee: 15_000_000,
      }),
    });
    // available 7.6 → spendable 2.35: bridge 1.25 + float ~1.71 > 2.35 ⇒ refuse
    expect(await ensureGasFromUsdc(deps, 'd8', 7_600_000n)).toBe(0n);
    expect(swapped).toBe(false); // nothing moved
    expect(deps.store.getKv('gas_topup_usdc:d8')).toBe('0:route_too_thin');
  });

  it('a pending marker (unknown outcome) never re-bridges; a failed marker retries', async () => {
    const store = mkStore();
    store.kv.set('gas_topup_usdc:d5', 'pending:3000000');
    let fetched = false;
    const deps = usdcDeps({ store, jsonFetch: async () => ((fetched = true), {}) });
    expect(await ensureGasFromUsdc(deps, 'd5', 9_000_000n)).toBe(0n);
    expect(fetched).toBe(false);

    const hex = mkSignedTxHex(payer);
    const store2 = mkStore();
    store2.kv.set('gas_topup_usdc:d6', 'failed:expired');
    const deps2 = usdcDeps({
      store: store2,
      jsonFetch: async (url) => ({
        estimation: {
          dstChainTokenOut: { amount: (READY * 2n).toString() },
          srcChainTokenIn: { amount: new URL(url).searchParams.get('srcChainTokenInAmount')! },
        },
        tx: { data: hex },
        orderId: '0xoid',
      }),
    });
    expect(await ensureGasFromUsdc(deps2, 'd6', 9_000_000n)).toBe(1_250_000n); // retried after proven-dead
  });
});

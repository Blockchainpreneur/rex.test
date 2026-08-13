// M6.3 — Jupiter client, PumpSwap reserve reader, TWAP executor discipline.

import { describe, expect, it } from 'vitest';
import { JupiterClient, type JupQuote } from '../src/fund/jupiter.js';
import {
  discoverPoolVaults,
  readPoolReserves,
  reserveUsdSolSide,
  spotUsdPerRex,
  TOKEN_PROGRAM_2022,
  TOKEN_PROGRAM_CLASSIC,
  type RpcJson,
} from '../src/fund/pumpswap.js';
import { executeTwapBuy, MAX_CONSECUTIVE_SKIPS, type TwapBuyDeps } from '../src/fund/twapExec.js';
import { REX_BASE, REX_MINT_MAINNET } from '../src/fund/index.js';
import { SOL_MINT } from '../src/fund/watcher.js';

// ------------------------------------------------------------------ jupiter
describe('JupiterClient', () => {
  it('builds the quote URL, validates output, and keeps raw for /swap', async () => {
    const urls: string[] = [];
    const client = new JupiterClient(
      async (url) => {
        urls.push(url);
        return { outAmount: '123', inAmount: '1', priceImpactPct: '0.001', routePlan: [] };
      },
      async (_url, body) => {
        expect((body as { quoteResponse: unknown }).quoteResponse).toBeTruthy();
        return { swapTransaction: 'YmFzZTY0' };
      },
    );
    const q = await client.quote({
      inputMint: SOL_MINT,
      outputMint: REX_MINT_MAINNET,
      amountRaw: 5_000_000n,
      slippageBps: 100,
    });
    expect(urls[0]).toContain('amount=5000000');
    expect(urls[0]).toContain('slippageBps=100');
    const tx = await client.swapTx(q, 'User111');
    expect(tx.swapTransaction).toBe('YmFzZTY0');
  });

  it('throws on error payloads and zero-out quotes', async () => {
    const err = new JupiterClient(async () => ({ error: 'no route' }));
    await expect(
      err.quote({ inputMint: 'a', outputMint: 'b', amountRaw: 1n, slippageBps: 100 }),
    ).rejects.toThrow(/no route/);
    const zero = new JupiterClient(async () => ({ outAmount: '0' }));
    await expect(
      zero.quote({ inputMint: 'a', outputMint: 'b', amountRaw: 1n, slippageBps: 100 }),
    ).rejects.toThrow(/zero out/);
  });
});

// ----------------------------------------------------------------- pumpswap
const tokenAcct = (pubkey: string, mint: string, amount: string) => ({
  pubkey,
  account: { data: { parsed: { info: { mint, tokenAmount: { amount } } } } },
});

describe('pumpswap reserves', () => {
  const rpc: RpcJson = async (method, params) => {
    if (method === 'getTokenAccountsByOwner') {
      const program = (params[1] as { programId: string }).programId;
      if (program === TOKEN_PROGRAM_CLASSIC) {
        return { value: [tokenAcct('VaultSol', SOL_MINT, '219174001301')] };
      }
      if (program === TOKEN_PROGRAM_2022) {
        return { value: [tokenAcct('VaultRex', REX_MINT_MAINNET, '91756527879421')] };
      }
    }
    if (method === 'getMultipleAccounts') {
      return {
        value: [
          { data: { parsed: { info: { tokenAmount: { amount: '219174001301' } } } } },
          { data: { parsed: { info: { tokenAmount: { amount: '91756527879421' } } } } },
        ],
      };
    }
    throw new Error(`unexpected ${method}`);
  };

  it('discovers vaults across BOTH token programs (REX is token-2022)', async () => {
    const vaults = await discoverPoolVaults(rpc, 'Pool111');
    expect(vaults).toEqual({ solVault: 'VaultSol', rexVault: 'VaultRex' });
  });

  it('reads reserves and derives the live-verified USD figures', async () => {
    const r = await readPoolReserves(rpc, { solVault: 'VaultSol', rexVault: 'VaultRex' });
    expect(r.solLamports).toBe(219_174_001_301n);
    // Live-verified 2026-08-05: SOL side ≈ $16.2K at SOL=$74.03, spot ≈ $0.000177/REX
    expect(reserveUsdSolSide(r, 74.03)).toBeCloseTo(16_225, 0);
    expect(spotUsdPerRex(r, 74.03, REX_BASE)).toBeCloseTo(0.0001768, 7);
  });

  it('fails loud on missing vaults or empty reserves', async () => {
    const empty: RpcJson = async (m) =>
      m === 'getTokenAccountsByOwner' ? { value: [] } : { value: [null, null] };
    await expect(discoverPoolVaults(empty, 'Pool111')).rejects.toThrow(/vaults not found/);
    await expect(
      readPoolReserves(empty, { solVault: 'a', rexVault: 'b' }),
    ).rejects.toThrow(/vault account missing/);
  });
});

// ------------------------------------------------------------- twap executor
function mkDeps(over: Partial<TwapBuyDeps> & { impact?: string; reserveUsd?: number }) {
  const sleeps: number[] = [];
  const swaps: bigint[] = [];
  const deps: TwapBuyDeps = {
    readReserveUsd: async () => over.reserveUsd ?? 16_000,
    solUsd: async () => 74,
    quote: async (lamportsIn) =>
      ({
        inAmount: lamportsIn.toString(),
        outAmount: (lamportsIn * 400n).toString(), // ~REX units per lamport, arbitrary
        priceImpactPct: over.impact ?? '0.0001',
        raw: {},
      }) as unknown as JupQuote,
    executeSwap: async (q) => {
      const units = BigInt(q.outAmount);
      swaps.push(units);
      return { outUnits: units, sig: `sig${swaps.length}` };
    },
    sleep: async (ms) => void sleeps.push(ms),
    rand: () => 0.5, // jitter-neutral
    ...over,
  };
  return { deps, sleeps, swaps };
}

describe('executeTwapBuy', () => {
  it('single tranche when amount fits under 0.5% of reserve', async () => {
    const { deps } = mkDeps({});
    const res = await executeTwapBuy(deps, 5.5, 300, 100); // $5.5 ≤ $80 cap
    expect(res.tranches).toHaveLength(1);
    expect(res.alert).toBeNull();
    expect(res.spentUsd).toBeCloseTo(5.5, 9);
    expect(res.totalUnits).toBe(BigInt(res.tranches[0]!.units));
  });

  it('splits a large amount into ≤0.5%-of-reserve tranches, jitter capped', async () => {
    const { deps } = mkDeps({ rand: () => 0.999 }); // max upward jitter
    const res = await executeTwapBuy(deps, 300, 300, 100); // cap = $80
    expect(res.tranches.length).toBeGreaterThanOrEqual(4);
    for (const t of res.tranches) expect(t.usd).toBeLessThanOrEqual(16_000 * 0.005 + 1e-9);
    expect(res.spentUsd).toBeCloseTo(300, 6);
  });

  it('aborts tranches on impact > budget WITHOUT raising slippage; parks after cap', async () => {
    const { deps, swaps } = mkDeps({ impact: '0.02' }); // 2% > 100bps
    const res = await executeTwapBuy(deps, 50, 300, 100);
    expect(swaps).toHaveLength(0); // never forced a fill
    expect(res.alert).toMatch(/parked for ops/);
    expect(res.spentUsd).toBe(0);
  });

  it(`recovers if impact clears before ${MAX_CONSECUTIVE_SKIPS} consecutive skips`, async () => {
    let calls = 0;
    const { deps } = mkDeps({});
    deps.quote = async (lamportsIn) =>
      ({
        inAmount: lamportsIn.toString(),
        outAmount: (lamportsIn * 400n).toString(),
        priceImpactPct: calls++ < 3 ? '0.02' : '0.0001', // clears on 4th try
        raw: {},
      }) as unknown as JupQuote;
    const res = await executeTwapBuy(deps, 5, 300, 100);
    expect(res.alert).toBeNull();
    expect(res.tranches).toHaveLength(1);
  });

  it('SEV-2: a mid-buy throw RETURNS with alert + the REX already bought (never discards it)', async () => {
    const { deps } = mkDeps({ reserveUsd: 16_000 }); // cap $80 → $300 needs several tranches
    let calls = 0;
    deps.executeSwap = async (q) => {
      calls += 1;
      if (calls === 1) return { outUnits: BigInt(q.outAmount), sig: 'sig1' };
      throw new Error('rpc 429 mid-buy'); // 2nd tranche blows up after the 1st filled
    };
    const res = await executeTwapBuy(deps, 300, 300, 100);
    expect(res.alert).toMatch(/mid-buy error/);
    expect(res.totalUnits).toBeGreaterThan(0n); // the 1st tranche's REX is carried, not lost
    expect(res.tranches.length).toBe(1);
  });

  it('throws upstream (planTwap) when the amount cannot fit MAX_TRANCHES', async () => {
    const { deps } = mkDeps({ reserveUsd: 100 }); // cap $0.50/tranche
    await expect(executeTwapBuy(deps, 1_000, 300, 100)).rejects.toThrow(/MAX_TRANCHES/);
  });
});

// ------------------------------------------------------------- swap account
import { outUnitsFromMeta } from '../src/fund/swapSend.js';

describe('outUnitsFromMeta', () => {
  const bal = (accountIndex: number, mint: string, owner: string, amount: string) => ({
    accountIndex, mint, owner, uiTokenAmount: { amount },
  });
  it('sums positive deltas of the out-mint owned by the signer only', () => {
    const units = outUnitsFromMeta(
      {
        err: null,
        preTokenBalances: [bal(2, REX_MINT_MAINNET, 'Plat', '1000')],
        postTokenBalances: [
          bal(2, REX_MINT_MAINNET, 'Plat', '5000'),
          bal(3, REX_MINT_MAINNET, 'PoolVault', '999999'),
        ],
      },
      'Plat',
      REX_MINT_MAINNET,
    );
    expect(units).toBe(4000n);
  });
  it('refuses failed txs and zero deltas', () => {
    expect(() => outUnitsFromMeta({ err: { k: 1 } }, 'P', 'M')).toThrow(/failed/);
    expect(() =>
      outUnitsFromMeta({ err: null, preTokenBalances: [], postTokenBalances: [] }, 'P', 'M'),
    ).toThrow(/refusing to credit/);
  });
});

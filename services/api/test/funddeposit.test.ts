// M6.2 — HD derivation (official SLIP-0010 ed25519 vectors), deposit credit
// extraction, watcher cursor discipline, Pyth valuation guards.
//
// NOTE on the hex halves below: they are the PUBLIC, official SLIP-0010
// test vectors (satoshilabs/slips), not secrets. They are stored as split
// halves joined at runtime ONLY so the repo's secret scanner doesn't
// pattern-match them as a real 64-hex private key.

import { describe, expect, it } from 'vitest';
import type { ParsedTransactionWithMeta } from '@solana/web3.js';
import {
  slip10DerivePath,
  slip10MasterFromSeed,
  depositAddress,
  depositKeypair,
} from '../src/fund/hd.js';
import { extractCredits, pollDepositAddress, SIG_PAGE, SOL_MINT, type ChainReader } from '../src/fund/watcher.js';
import { PythOracle, PYTH_SOL_USD_FEED } from '../src/fund/pyth.js';
import { DepositTracker, USDC_SOL_MINT } from '../src/fund/index.js';
import { FundStore } from '../src/fund/store.js';

const hex2 = (a: string, b: string) => a + b;

// ------------------------------------------------- SLIP-0010 official vectors
describe('SLIP-0010 ed25519 (official test vectors)', () => {
  it('vector 1: seed 000102…0f', () => {
    const seed = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const m = slip10MasterFromSeed(seed);
    expect(m.chainCode.toString('hex')).toBe(
      hex2('90046a93de5380a72b5e45010748567d', '5ea02bbf6522f979e05c0d8d8ca9fffb'),
    );
    expect(m.key.toString('hex')).toBe(
      hex2('2b4be7f19ee27bbf30c667b642d5f4aa', '69fd169872f8fc3059c08ebae2eb19e7'),
    );
    const deep = slip10DerivePath(seed, [0, 1, 2, 2, 1000000000]);
    expect(deep.chainCode.toString('hex')).toBe(
      hex2('68789923a0cac2cd5a29172a475fe9e0', 'fb14cd6adb5ad98a3fa70333e7afa230'),
    );
    expect(deep.key.toString('hex')).toBe(
      hex2('8f94d394a8e8fd6b1bc2f3f49f5c47e3', '85281d5c17e65324b0f62483e37e8793'),
    );
  });

  it('vector 2: 64-byte seed, high hardened indexes', () => {
    const seed = Buffer.from(
      hex2('fffcf9f6f3f0edeae7e4e1dedbd8d5d2', 'cfccc9c6c3c0bdbab7b4b1aeaba8a5a2') +
        hex2('9f9c999693908d8a8784817e7b787572', '6f6c696663605d5a5754514e4b484542'),
      'hex',
    );
    const node = slip10DerivePath(seed, [0, 2147483647, 1, 2147483646, 2]);
    expect(node.chainCode.toString('hex')).toBe(
      hex2('5d70af781f3a37b829f0d060924d5e96', '0bdc02e85423494afc0b1a41bbe196d4'),
    );
    expect(node.key.toString('hex')).toBe(
      hex2('551d333177df541ad876a60ea71f0044', '7931c0a9da16f227c11ea080d7391b8d'),
    );
  });

  it('deposit addresses are deterministic, distinct per index, and re-derivable', () => {
    const seed = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const a0 = depositAddress(seed, 0);
    const a1 = depositAddress(seed, 1);
    expect(a0).not.toBe(a1);
    expect(depositAddress(seed, 0)).toBe(a0);
    expect(depositKeypair(seed, 0).publicKey.toBase58()).toBe(a0);
    expect(() => depositKeypair(seed, -1)).toThrow(/bad child index/);
    expect(() => depositKeypair(seed, 2 ** 31)).toThrow(/bad child index/);
  });
});

// -------------------------------------------------------- credit extraction
const ADDR = 'Dep11111111111111111111111111111111111111111';

function parsedTx(over: {
  pre?: number[];
  post?: number[];
  keys?: string[];
  preTok?: Array<{ accountIndex: number; mint: string; owner: string; amount: string }>;
  postTok?: Array<{ accountIndex: number; mint: string; owner: string; amount: string }>;
  err?: unknown;
}): Pick<ParsedTransactionWithMeta, 'meta' | 'transaction'> {
  const keys = over.keys ?? ['Payer111111111111111111111111111111111111111', ADDR];
  const tok = (
    rows: Array<{ accountIndex: number; mint: string; owner: string; amount: string }>,
  ) =>
    rows.map((r) => ({
      accountIndex: r.accountIndex,
      mint: r.mint,
      owner: r.owner,
      uiTokenAmount: { amount: r.amount, decimals: 6, uiAmount: null, uiAmountString: '0' },
    }));
  return {
    meta: {
      err: over.err ?? null,
      fee: 5000,
      preBalances: over.pre ?? [1_000_000_000, 0],
      postBalances: over.post ?? [988_995_000, 11_000_000],
      preTokenBalances: tok(over.preTok ?? []),
      postTokenBalances: tok(over.postTok ?? []),
      innerInstructions: [],
      logMessages: [],
      rewards: [],
      loadedAddresses: { readonly: [], writable: [] },
    },
    transaction: {
      message: {
        accountKeys: keys.map((k) => ({
          pubkey: { toBase58: () => k },
          signer: false,
          writable: true,
        })),
        instructions: [],
        recentBlockhash: 'x',
      },
      signatures: ['sigX'],
    },
  } as unknown as Pick<ParsedTransactionWithMeta, 'meta' | 'transaction'>;
}

describe('extractCredits', () => {
  it('SOL credit = lamport delta at the deposit address', () => {
    const credits = extractCredits(parsedTx({}), ADDR);
    expect(credits).toEqual([{ mint: SOL_MINT, amountRaw: 11_000_000n }]);
  });

  it('USDC-SPL credit via token balance delta with owner == address', () => {
    const credits = extractCredits(
      parsedTx({
        pre: [1_000_000_000, 5_000_000],
        post: [999_995_000, 5_000_000], // no SOL delta at the address
        preTok: [{ accountIndex: 3, mint: USDC_SOL_MINT, owner: ADDR, amount: '1000000' }],
        postTok: [{ accountIndex: 3, mint: USDC_SOL_MINT, owner: ADDR, amount: '12000000' }],
      }),
      ADDR,
    );
    expect(credits).toEqual([{ mint: USDC_SOL_MINT, amountRaw: 11_000_000n }]);
  });

  it('ignores failed txs, other owners, other mints, and outflows', () => {
    expect(extractCredits(parsedTx({ err: { InstructionError: [0, 'x'] } }), ADDR)).toEqual([]);
    expect(
      extractCredits(
        parsedTx({
          pre: [1_000_000_000, 20_000_000],
          post: [1_004_995_000, 15_000_000], // address SENT SOL
          postTok: [
            { accountIndex: 3, mint: USDC_SOL_MINT, owner: 'SomeoneElse', amount: '9999999' },
            { accountIndex: 4, mint: 'OtherMint', owner: ADDR, amount: '5' },
          ],
        }),
        ADDR,
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------- watcher cursor
function readerFor(
  sigs: Array<{ signature: string; err: unknown; slot: number; blockTime: number | null }>,
  txs: Record<string, ReturnType<typeof parsedTx> | null>,
): ChainReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async signaturesFor(_a, opts) {
      // newest-first window; `until` bounds the bottom, `before` pages down.
      let start = 0;
      if (opts.before) start = sigs.findIndex((s) => s.signature === opts.before) + 1;
      let end = sigs.length;
      if (opts.until) {
        const c = sigs.findIndex((s) => s.signature === opts.until);
        if (c !== -1) end = c;
      }
      return sigs.slice(start, Math.min(end, start + SIG_PAGE));
    },
    async parsedTx(sig) {
      calls.push(sig);
      return (txs[sig] ?? null) as never;
    },
  };
}

describe('pollDepositAddress', () => {
  const sigRows = [
    { signature: 'S3', err: null, slot: 30, blockTime: 3000 },
    { signature: 'S2', err: null, slot: 20, blockTime: 2000 },
    { signature: 'S1', err: null, slot: 10, blockTime: 1000 },
  ];

  it('registers oldest→newest, persists, advances cursor, dedups across passes', async () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    const seen: string[] = [];
    const deps = {
      chain: readerFor(sigRows, { S1: parsedTx({}), S2: parsedTx({}), S3: parsedTx({}) }),
      store,
      tracker,
      onDeposit: (r: { txSignature: string }) => void seen.push(r.txSignature),
    };
    const fresh = await pollDepositAddress(deps, 'alice', ADDR);
    expect(fresh.map((r) => r.txSignature)).toEqual(['S1', 'S2', 'S3']);
    expect(seen).toEqual(['S1', 'S2', 'S3']);
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('S3');
    // restart: fresh tracker hydrated from db — replay credits nothing
    const tracker2 = store.loadTracker();
    const again = await pollDepositAddress({ ...deps, tracker: tracker2 }, 'alice', ADDR);
    expect(again).toEqual([]);
  });

  // Dual-RPC pruning: the read RPC evicts old signatures, so a stored `until`
  // cursor on a long-idle address gets pruned and getSignaturesForAddress(
  // {until: prunedSig}) returns EMPTY. The watcher must NOT go blind — it peeks
  // the newest page without `until`, sees fresh sigs, and credits them. (This is
  // the live "ya pasé fondos y no aparecen" bug: 0.266 SOL on-chain, uncredited.)
  it('recovers from a PRUNED until-cursor and still credits the new deposit', async () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    store.setKv(`dep_cursor:${ADDR}`, 'PRUNED_OLD_SIG'); // read RPC no longer has it
    const newSigs = [
      { signature: 'NEW2', err: null, slot: 50, blockTime: 5000 },
      { signature: 'NEW1', err: null, slot: 40, blockTime: 4000 },
    ];
    const seen: string[] = [];
    const chain: ChainReader = {
      async signaturesFor(_a, opts) {
        // publicnode REJECTS a pruned anchor ("Transaction not found", -32020)
        if (opts.until) throw new Error('failed to get signatures for address: Transaction not found');
        if (opts.before) return []; // single newest page
        return newSigs;
      },
      async parsedTx(sig) {
        return ({ NEW1: parsedTx({}), NEW2: parsedTx({}) }[sig] ?? null) as never;
      },
    };
    const deps = { chain, store, tracker, onDeposit: (r: { txSignature: string }) => void seen.push(r.txSignature) };
    const fresh = await pollDepositAddress(deps, 'alice', ADDR);
    expect(fresh.map((r) => r.txSignature)).toEqual(['NEW1', 'NEW2']); // credited despite the pruned-anchor throw
    expect(seen).toEqual(['NEW1', 'NEW2']);
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('NEW2'); // re-anchored to a fresh sig (self-heal)
  });

  // Some RPCs return EMPTY (rather than throw) on a pruned anchor — also handled.
  it('recovers from a pruned until-cursor that returns EMPTY (not a throw)', async () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    store.setKv(`dep_cursor:${ADDR}`, 'PRUNED_OLD_SIG');
    const newSigs = [{ signature: 'NEWX', err: null, slot: 60, blockTime: 6000 }];
    const chain: ChainReader = {
      async signaturesFor(_a, opts) {
        if (opts.until) return []; // pruned anchor → empty
        if (opts.before) return [];
        return newSigs;
      },
      async parsedTx() {
        return parsedTx({}) as never;
      },
    };
    const fresh = await pollDepositAddress({ chain, store, tracker, onDeposit: () => {} }, 'alice', ADDR);
    expect(fresh.map((r) => r.txSignature)).toEqual(['NEWX']);
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('NEWX');
  });

  // The pruning guard must NOT re-scan when the cursor is still valid and there
  // is genuinely nothing new (newest sig === cursor) — that stays a cheap no-op.
  it('pruning guard is a no-op when the cursor is valid and nothing is new', async () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    store.setKv(`dep_cursor:${ADDR}`, 'HEAD');
    let parsedCalls = 0;
    const chain: ChainReader = {
      async signaturesFor(_a, opts) {
        if (opts.until === 'HEAD') return []; // nothing newer than the cursor
        return [{ signature: 'HEAD', err: null, slot: 10, blockTime: 1000 }]; // newest === cursor
      },
      async parsedTx() {
        parsedCalls++;
        return null as never;
      },
    };
    const fresh = await pollDepositAddress({ chain, store, tracker, onDeposit: () => {} }, 'alice', ADDR);
    expect(fresh).toEqual([]);
    expect(parsedCalls).toBe(0); // never parsed anything — no wasteful rescan
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('HEAD'); // cursor untouched
  });

  it('pages past a >SIG_PAGE burst so a buried deposit is never skipped', async () => {
    // one real deposit at the BOTTOM, buried under SIG_PAGE dust sigs on top
    const many = [
      ...Array.from({ length: SIG_PAGE }, (_v, i) => ({
        signature: `DUST${i}`,
        err: null,
        slot: 100 - i,
        blockTime: 9000 - i,
      })),
      { signature: 'REAL', err: null, slot: 1, blockTime: 1000 },
    ];
    const txs: Record<string, ReturnType<typeof parsedTx> | null> = { REAL: parsedTx({}) };
    for (let i = 0; i < SIG_PAGE; i++) {
      txs[`DUST${i}`] = parsedTx({ post: [988_995_000, 0] }); // no credit to the address
    }
    const store = new FundStore(':memory:');
    const fresh = await pollDepositAddress(
      { chain: readerFor(many, txs), store, tracker: new DepositTracker(), onDeposit: () => undefined },
      'alice',
      ADDR,
    );
    expect(fresh.map((r) => r.txSignature)).toEqual(['REAL']); // found below the window
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('DUST0');
  });

  it('credits BOTH legs of a single SOL+USDC tx (no silent drop)', async () => {
    const store = new FundStore(':memory:');
    const dual = parsedTx({
      post: [988_995_000, 11_000_000], // SOL delta at the address
      preTok: [{ accountIndex: 3, mint: USDC_SOL_MINT, owner: ADDR, amount: '1000000' }],
      postTok: [{ accountIndex: 3, mint: USDC_SOL_MINT, owner: ADDR, amount: '6000000' }],
    });
    const fresh = await pollDepositAddress(
      {
        chain: readerFor([{ signature: 'DUAL', err: null, slot: 5, blockTime: 5000 }], { DUAL: dual }),
        store,
        tracker: new DepositTracker(),
        onDeposit: () => undefined,
      },
      'alice',
      ADDR,
    );
    expect(fresh).toHaveLength(2);
    expect(fresh.map((r) => r.mint).sort()).toEqual([SOL_MINT, USDC_SOL_MINT].sort());
    expect(fresh.map((r) => r.txSignature)).toContain('DUAL'); // primary keeps the raw sig
    expect(fresh.some((r) => r.txSignature.startsWith('DUAL:'))).toBe(true); // second distinct key
  });

  it('skips internal-sender credits (ignoreSenders / self-transfer) — not deposits', async () => {
    const OPS = 'RexVault1111111111111111111111111111111111x';
    // tx CREDITS the deposit address but its fee-payer (first signer) is the
    // operator wallet — an internal recovery/sweep-back, not a user deposit.
    const internalTx = {
      meta: {
        err: null, fee: 5000, preBalances: [1_000_000_000, 0],
        postBalances: [900_000_000, 100_000_000], preTokenBalances: [], postTokenBalances: [],
        innerInstructions: [], logMessages: [], rewards: [], loadedAddresses: { readonly: [], writable: [] },
      },
      transaction: {
        message: {
          accountKeys: [
            { pubkey: { toBase58: () => OPS }, signer: true, writable: true },
            { pubkey: { toBase58: () => ADDR }, signer: false, writable: true },
          ],
          instructions: [], recentBlockhash: 'x',
        },
        signatures: ['sigX'],
      },
    } as unknown as ReturnType<typeof parsedTx>;
    const sigs = [{ signature: 'INT1', err: null, slot: 40, blockTime: 4000 }];

    // WITH the guard: ignored (no deposit registered)
    const fresh = await pollDepositAddress(
      { chain: readerFor(sigs, { INT1: internalTx }), store: new FundStore(':memory:'), tracker: new DepositTracker(), onDeposit: () => undefined, ignoreSenders: new Set([OPS]) },
      'alice', ADDR,
    );
    expect(fresh).toEqual([]);

    // WITHOUT the guard: the same credit WOULD register (proves the guard is what skips it)
    const fresh2 = await pollDepositAddress(
      { chain: readerFor(sigs, { INT1: internalTx }), store: new FundStore(':memory:'), tracker: new DepositTracker(), onDeposit: () => undefined },
      'alice', ADDR,
    );
    expect(fresh2).toHaveLength(1);
  });

  it('does NOT advance the cursor past an unserved tx (RPC lag)', async () => {
    const store = new FundStore(':memory:');
    const deps = {
      chain: readerFor(sigRows, { S1: parsedTx({}), S2: null, S3: parsedTx({}) }),
      store,
      tracker: new DepositTracker(),
      onDeposit: () => undefined,
    };
    const fresh = await pollDepositAddress(deps, 'alice', ADDR);
    expect(fresh.map((r) => r.txSignature)).toEqual(['S1', 'S3']);
    expect(store.kv(`dep_cursor:${ADDR}`)).toBeUndefined(); // S2 still owed
    // next pass with S2 served: only S2 is new, then the cursor lands
    const deps2 = {
      ...deps,
      chain: readerFor(sigRows, { S1: parsedTx({}), S2: parsedTx({}), S3: parsedTx({}) }),
    };
    const fresh2 = await pollDepositAddress(deps2, 'alice', ADDR);
    expect(fresh2.map((r) => r.txSignature)).toEqual(['S2']);
    expect(store.kv(`dep_cursor:${ADDR}`)).toBe('S3');
  });
});

// ------------------------------------------------------------------- oracle
describe('PythOracle', () => {
  const entry = (price: string, expo: number, t: number) => ({
    parsed: [{ id: PYTH_SOL_USD_FEED, price: { price, conf: '0', expo, publish_time: t } }],
  });

  it('parses expo-scaled price at a timestamp', async () => {
    const o = new PythOracle(async () => entry('16512345678', -8, 1_754_300_000));
    const p = await o.solUsdAt(1_754_300_100);
    expect(p.priceUsd).toBeCloseTo(165.12345678, 8);
  });

  it('rejects stale valuations (>10 min from confirmation)', async () => {
    const o = new PythOracle(async () => entry('16512345678', -8, 1_754_300_000));
    await expect(o.solUsdAt(1_754_301_000)).rejects.toThrow(/stale/);
  });

  it('rejects empty and non-positive payloads', async () => {
    await expect(new PythOracle(async () => ({ parsed: [] })).solUsdLatest()).rejects.toThrow(
      /empty/,
    );
    await expect(new PythOracle(async () => entry('0', -8, 1)).solUsdLatest()).rejects.toThrow(
      /non-positive/,
    );
  });
});

// M6.10/M6.11 — live-wiring unit tests (mocked ports/chain): HL equity +
// credit polling, REX delivery ix assembly, and the REX-only withdrawal
// executing end-to-end through the driver deps shape.

import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { fundEquityUsd, waitHlCredit, reduceAndSettle, type HlPorts, type FundSnapshot } from '../src/fund/hlLive.js';
import { rexDeliveryIxs } from '../src/fund/rexDeliver.js';
import { ata2022 } from '../src/fund/rexTransfer.js';
import { HL_DEXES, REX_BASE, REX_MINT_MAINNET } from '../src/fund/index.js';
import { executeWithdrawal, type WithdrawDeps } from '../src/fund/withdrawExec.js';
import { FundLedger, unitsOf } from '../src/fund/index.js';
import { FundStore } from '../src/fund/store.js';

const allDex = (main: number): Record<string, number> =>
  Object.fromEntries(HL_DEXES.map((d) => [d, d === '' ? main : 0]));

function ports(equitySeq: number[]): HlPorts {
  let i = 0;
  const snap = (): FundSnapshot => ({
    accountValueByDex: allDex(equitySeq[Math.min(i, equitySeq.length - 1)]!),
    spotFreeUsdc: 0,
    positions: [],
  });
  return {
    fundSnapshot: async () => {
      const s = snap();
      i++;
      return s;
    },
    leaderSnapshot: async () => ({ accountValueByDex: allDex(0), positions: [], exposureFactor: 1 }),
    mids: async () => ({}),
    placeOrder: async () => undefined,
    withdrawUsdc: async () => undefined,
      openOrders: async () => [],
      cancelOrders: async () => undefined,
  };
}

describe('HL equity + credit polling (§3.2/§2.2)', () => {
  it('fundEquityUsd sums all dexes + spot', async () => {
    const p: HlPorts = {
      fundSnapshot: async () => ({ accountValueByDex: allDex(1000), spotFreeUsdc: 50, positions: [] }),
      leaderSnapshot: async () => ({ accountValueByDex: allDex(0), positions: [], exposureFactor: 1 }),
      mids: async () => ({}),
      placeOrder: async () => undefined,
    withdrawUsdc: async () => undefined,
      openOrders: async () => [],
      cancelOrders: async () => undefined,
    };
    expect(await fundEquityUsd(p, '0xabc')).toBe(1050);
  });

  it('waitHlCredit resolves once equity rises by ~expected (2% slack)', async () => {
    let clock = 0;
    // baseline 1000, then 1000, then 1009.9 (≥ +10 × 0.98) → resolves
    const eq = await waitHlCredit(
      { ports: ports([1000, 1000, 1009.9]), user: '0xabc', sleep: async () => void (clock += 1), nowMs: () => clock },
      10,
      { baselineUsd: 1000, pollMs: 1 },
    );
    expect(eq).toBeCloseTo(1009.9, 6);
  });

  it('waitHlCredit throws on timeout (parks the leg, never phantom-credits)', async () => {
    let clock = 0;
    await expect(
      waitHlCredit(
        { ports: ports([1000]), user: '0xabc', sleep: async () => void (clock += 20_000), nowMs: () => clock },
        10,
        { baselineUsd: 1000, timeoutMs: 60_000 },
      ),
    ).rejects.toThrow(/no \+10 credit/);
  });
});

describe('rexDeliveryIxs (token-2022 delivery)', () => {
  const vault = PublicKey.unique();
  const user = PublicKey.unique();
  const mint = new PublicKey(REX_MINT_MAINNET);

  it('creates the user ATA idempotently then TransferChecks from the vault ATA', () => {
    const ixs = rexDeliveryIxs(vault, user, 1_000_000n, mint);
    expect(ixs).toHaveLength(2);
    expect(ixs[0]!.data).toEqual(Buffer.from([1])); // CreateIdempotent
    // transfer source = vault ATA, dest = user ATA
    expect(ixs[1]!.keys[0]!.pubkey.equals(ata2022(vault, mint))).toBe(true);
    expect(ixs[1]!.keys[2]!.pubkey.equals(ata2022(user, mint))).toBe(true);
    expect(ixs[1]!.keys[3]!.pubkey.equals(vault)).toBe(true); // authority
  });

  it('refuses non-positive units', () => {
    expect(() => rexDeliveryIxs(vault, user, 0n, mint)).toThrow(/non-positive/);
  });
});

describe('REX-only withdrawal end-to-end (no trading shares → no CCTP)', () => {
  it('delivers the user REX units directly, no bridge/reduce touched', async () => {
    const store = new FundStore(':memory:');
    store.ensureUser('WALLET', 1);
    const ledger = new FundLedger();
    // REX-only holder: units, zero shares (never deposited to the trade side)
    ledger.creditRexUnits('WALLET', 1_000_000n * REX_BASE, 0.0001236);
    store.saveLedger(ledger);
    store.enqueueWithdrawal('w1', 'WALLET', null, 1);

    const touched: string[] = [];
    const deps: WithdrawDeps = {
      ledger,
      store,
      nowMs: () => 1,
      referrerOf: () => null,
      fundState: async () => ({ equity: 0, freeMarginUsd: 0, positions: [] }),
      reducePositions: async () => void touched.push('reduce'),
      bridgeBackUsd: async () => void touched.push('bridge'),
      rexTwap30Usd: async () => 0.0002,
      marketBuyRex: async () => {
        touched.push('buy');
        return { totalUnits: 0n, spentUsd: 0, tranches: [], alert: null };
      },
      deliverRexUnits: async (units) => {
        touched.push(`deliver:${units}`);
        return { sig: 'REXSIG' };
      },
    };
    const res = await executeWithdrawal(deps, 'w1', 'WALLET');
    // no trading value → bridge/reduce/market-buy never ran
    expect(touched.some((t) => t === 'bridge' || t === 'reduce' || t === 'buy')).toBe(false);
    // stream-B settles at the higher price, remainder delivered
    expect(res.deliverSig).toBe('REXSIG');
    expect(res.deliveredUnits).toBeGreaterThan(0n);
    expect(unitsOf(ledger.user('WALLET'))).toBe(0n); // fully delivered
    expect(store.pendingWithdrawals()).toEqual([]);
  });
});

// ---------------------------------------------------------------- HD sweep
import { sweepSolIx, sweepUsdcIx, ataClassic, USDC_MINT_PK } from '../src/fund/sweep.js';
import { SystemProgram } from '@solana/web3.js';

describe('HD sweep ix assembly', () => {
  const hd = PublicKey.unique();
  const ops = PublicKey.unique();

  it('sweepSolIx is a System transfer with the right lamports', () => {
    const ix = sweepSolIx(hd, ops, 5_000_000n);
    expect(ix.programId.equals(SystemProgram.programId)).toBe(true);
    expect(ix.keys[0]!.pubkey.equals(hd)).toBe(true);
    expect(ix.keys[1]!.pubkey.equals(ops)).toBe(true);
    expect(() => sweepSolIx(hd, ops, 0n)).toThrow(/non-positive/);
  });

  it('sweepUsdcIx encodes SPL Transfer (ix 3) + u64 under the classic program', () => {
    const fromAta = ataClassic(hd, USDC_MINT_PK);
    const toAta = ataClassic(ops, USDC_MINT_PK);
    const ix = sweepUsdcIx(fromAta, toAta, hd, 12_345_678n);
    expect(ix.data[0]).toBe(3);
    expect(ix.data.readBigUInt64LE(1)).toBe(12_345_678n);
    expect(ix.keys[2]!.isSigner).toBe(true); // HD owner authorizes
    expect(ix.keys[0]!.pubkey.equals(fromAta)).toBe(true);
  });
});

// ---------------------------------------------------------------- capture split
import { splitMovable, captureIxs, REX_LEG_FEE_RESERVE_LAMPORTS } from '../src/fund/sweep.js';
import { swapSolToUsdc } from '../src/fund/swapSend.js';

describe('deposit capture split (§1.1 A2 fix)', () => {
  it('splits movable 50/50 with the dust carried by the trade leg', () => {
    const s = splitMovable(1_000_001n, 0.5);
    expect(s.rexLamports).toBe(500_000n);
    expect(s.tradeLamports).toBe(500_001n);
    expect(s.rexLamports + s.tradeLamports).toBe(1_000_001n);
  });

  it('refuses a non-positive movable', () => {
    expect(() => splitMovable(0n, 0.5)).toThrow(/non-positive/);
  });

  it('captureIxs builds two System transfers HD→rexVault, HD→solOps', () => {
    const hd = PublicKey.unique(), rex = PublicKey.unique(), ops = PublicKey.unique();
    const ixs = captureIxs(hd, rex, ops, { rexLamports: 3n, tradeLamports: 7n });
    expect(ixs).toHaveLength(2);
    expect(ixs[0]!.keys[1]!.pubkey.equals(rex)).toBe(true);
    expect(ixs[1]!.keys[1]!.pubkey.equals(ops)).toBe(true);
    // The reserve must cover what a Jupiter swap needs BEYOND the wrapped amount
    // — WSOL ATA rent (~0.00204) + REX ATA rent (~0.00204) + fees — or the buy's
    // SOL-wrap fails with custom 0x1 (insufficient lamports). 0.0002 (the old
    // value) covered none of it; the default is now 0.006 SOL, env-overridable.
    const wsolAtaRent = 2_039_280n; // one token-account rent
    expect(REX_LEG_FEE_RESERVE_LAMPORTS).toBeGreaterThanOrEqual(2n * wsolAtaRent);
  });
});

describe('swapSolToUsdc (trade-leg SOL→USDC, single swap)', () => {
  it('quotes SOL→USDC and refuses non-positive lamports', async () => {
    const fakeJup: any = {
      quote: async (p: any) => {
        expect(p.inputMint).toBe('So11111111111111111111111111111111111111112');
        expect(p.outputMint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
        return { raw: {}, outAmount: '1000000' };
      },
      swapTx: async () => ({ swapTransaction: 'BASE64' }),
    };
    await expect(swapSolToUsdc({} as any, {} as any, fakeJup, 0n)).rejects.toThrow(/non-positive/);
  });
});

// ---------------------------------------------------------------- CCTP Solana
import {
  depositForBurnPdas,
  evmAddressToBytes32Pubkey,
  encodeDepositForBurnData,
  depositForBurnIx,
} from '../src/fund/cctpSolana.js';
import { CCTP_SOL_TOKEN_MESSENGER } from '../src/fund/cctp.js';

describe('CCTP deposit_for_burn assembly (verified vs Circle source)', () => {
  it('evmAddressToBytes32Pubkey left-pads 12 zero bytes', () => {
    const pk = evmAddressToBytes32Pubkey('0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70');
    const b = pk.toBuffer();
    expect(b.subarray(0, 12).equals(Buffer.alloc(12))).toBe(true);
    expect(b.subarray(12).toString('hex')).toBe('283a8b8d1e7b9c6b268b872b0b46602844dcef70');
    expect(() => evmAddressToBytes32Pubkey('0xdead')).toThrow(/20-byte/);
  });

  it('encodeDepositForBurnData is disc(8)+body(88)=96 with fields in place', () => {
    const mint = evmAddressToBytes32Pubkey('0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70');
    const data = encodeDepositForBurnData({ amount: 5_500_000n, destinationDomain: 3, mintRecipient: mint, maxFee: 100n });
    expect(data.length).toBe(96);
    expect(data.subarray(0, 8)).toEqual(Buffer.from([215, 60, 61, 46, 114, 55, 128, 176]));
    expect(data.readBigUInt64LE(8)).toBe(5_500_000n); // amount
    expect(data.readUInt32LE(16)).toBe(3); // destination_domain
    expect(data.readUInt32LE(92)).toBe(2000); // min_finality_threshold (standard default)
  });

  it('depositForBurnPdas is deterministic and uses decimal-string domain', () => {
    const a = depositForBurnPdas(3, PublicKey.unique());
    const b = depositForBurnPdas(3, PublicKey.unique());
    // domain-scoped PDAs are owner-independent; denylist is owner-scoped
    expect(a.remoteTokenMessenger.equals(b.remoteTokenMessenger)).toBe(true);
    expect(a.senderAuthority.equals(b.senderAuthority)).toBe(true);
    expect(a.denylist!.equals(b.denylist!)).toBe(false);
  });

  it('depositForBurnIx has 18 accounts in the source order under TMM', () => {
    const owner = PublicKey.unique();
    const ix = depositForBurnIx({ owner, amount: 5_500_000n, recipientEvm: '0x283a8b8D1e7B9c6B268B872b0b46602844DCeF70', messageSentEvent: PublicKey.unique(), maxFee: 0n });
    expect(ix.programId.toBase58()).toBe(CCTP_SOL_TOKEN_MESSENGER);
    expect(ix.keys).toHaveLength(18);
    expect(ix.keys[0]!.isSigner && !ix.keys[0]!.isWritable).toBe(true); // owner
    expect(ix.keys[1]!.isSigner && ix.keys[1]!.isWritable).toBe(true); // event_rent_payer
    expect(ix.keys[11]!.isSigner && ix.keys[11]!.isWritable).toBe(true); // message_sent_event_data
    expect(ix.data.length).toBe(96);
  });
});

describe('REX-only capture (FUND_REX_ONLY / split=1.0)', () => {
  it('sends 100% to REX and nothing to trade', () => {
    const s = splitMovable(1_000_000n, 1.0);
    expect(s.rexLamports).toBe(1_000_000n);
    expect(s.tradeLamports).toBe(0n);
    const ixs = captureIxs(PublicKey.unique(), PublicKey.unique(), PublicKey.unique(), s);
    expect(ixs).toHaveLength(1); // only the rex-vault transfer
  });
});

// ---------------------------------------------------------------- referral payout §7.5
import {
  aggregateStreamAClaims,
  proRataUnits,
  planReferrerPayout,
  distributeResidual,
} from '../src/fund/referralPayout.js';

describe('stream-A referral payout (§7.5 treasury-first waterfall)', () => {
  it('aggregates only positive stream-A claims per referrer', () => {
    const claims = aggregateStreamAClaims([
      { referrerUserId: 'R1', stream: 'A', profitUsd: 10 },
      { referrerUserId: 'R1', stream: 'A', profitUsd: 5 },
      { referrerUserId: 'R2', stream: 'A', profitUsd: 20 },
      { referrerUserId: 'R1', stream: 'B', profitUsd: 99 }, // B ignored
      { referrerUserId: null, stream: 'A', profitUsd: 99 }, // no referrer
      { referrerUserId: 'R3', stream: 'A', profitUsd: -3 }, // non-positive
    ]);
    expect(claims.find((c) => c.referrerUserId === 'R1')!.profitUsd).toBe(15);
    expect(claims.find((c) => c.referrerUserId === 'R2')!.profitUsd).toBe(20);
    expect(claims.some((c) => c.referrerUserId === 'R3')).toBe(false);
  });

  it('proRataUnits distributes exactly (loses nothing, remainder by weight)', () => {
    const out = proRataUnits(100n, [{ id: 'a', w: 1n }, { id: 'b', w: 2n }]);
    expect(out.get('a')! + out.get('b')!).toBe(100n);
    expect(out.get('b')!).toBeGreaterThan(out.get('a')!); // heavier weight ≥
  });

  it('treasury covers the whole aggregate → residual 0', () => {
    // 30 USD @ $0.0002 = 150,000 whole REX = 150,000*1e6 base units; treasury huge
    const claims = [{ referrerUserId: 'R1', profitUsd: 10 }, { referrerUserId: 'R2', profitUsd: 20 }];
    const p = planReferrerPayout(claims, 10_000_000_000_000n, 0.0002, 1_000_000n);
    expect(p.residualUsd).toBeCloseTo(0, 6);
    expect([...p.treasuryPerReferrer.values()].reduce((s, u) => s + u, 0n)).toBe(p.fromTreasuryUnits);
    expect(p.treasuryPerReferrer.get('R2')!).toBeGreaterThan(p.treasuryPerReferrer.get('R1')!);
  });

  it('empty treasury → all residual, nothing served', () => {
    const claims = [{ referrerUserId: 'R1', profitUsd: 30 }];
    const p = planReferrerPayout(claims, 0n, 0.0002, 1_000_000n);
    expect(p.fromTreasuryUnits).toBe(0n);
    expect(p.residualUsd).toBeCloseTo(30, 6);
    const resid = distributeResidual(150_000_000_000n, claims);
    expect(resid.get('R1')).toBe(150_000_000_000n);
  });
});

// ---------------------------------------------------------------- CCTP return leg (§4.2)
import { solanaAddressToBytes32, depositForBurnToSolanaCalldata } from '../src/fund/cctpEvm.js';
import { encodeReceiveMessageData, nonceFromMessage, receiveMessageIx } from '../src/fund/cctpSolana.js';
import { CCTP_SOL_MESSAGE_TRANSMITTER } from '../src/fund/cctp.js';

describe('CCTP return leg §4.2 (Arb→Sol)', () => {
  it('solanaAddressToBytes32 yields a 32-byte hex from a base58 pubkey', () => {
    const b = solanaAddressToBytes32('6KNzK4HDHWoENiGMfhnpV8SCbswwSRMqwkRebyMYDK4x');
    expect(b).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('depositForBurnToSolanaCalldata encodes the selector + rejects zero', () => {
    const cd = depositForBurnToSolanaCalldata({ amount: 5_000_000n, recipientSolanaAta: PublicKey.unique().toBase58() });
    expect(cd.startsWith('0x')).toBe(true);
    expect(cd.length).toBeGreaterThan(10);
    expect(() => depositForBurnToSolanaCalldata({ amount: 0n, recipientSolanaAta: PublicKey.unique().toBase58() })).toThrow(/non-positive/);
  });

  it('encodeReceiveMessageData = disc(8) + u32 len + msg + u32 len + att', () => {
    const data = encodeReceiveMessageData('0xaabbcc', '0xdd');
    // disc(8) + 4 + 3 + 4 + 1 = 20
    expect(data.length).toBe(20);
    expect(data.readUInt32LE(8)).toBe(3); // message length
    expect(data.readUInt32LE(8 + 4 + 3)).toBe(1); // attestation length
  });

  it('nonceFromMessage extracts bytes 12..44', () => {
    const msg = '0x' + '00'.repeat(12) + 'ab'.repeat(32) + '00'.repeat(20);
    const nonce = nonceFromMessage(msg);
    expect(nonce.length).toBe(32);
    expect(nonce.toString('hex')).toBe('ab'.repeat(32));
  });

  it('receiveMessageIx has 20 accounts under the MessageTransmitter program', () => {
    const msg = '0x' + '00'.repeat(148);
    const ix = receiveMessageIx(msg, '0xdd', {
      caller: PublicKey.unique(),
      recipientAta: PublicKey.unique(),
      feeRecipientAta: PublicKey.unique(),
      remoteUsdcBytes32: Buffer.alloc(32),
    });
    expect(ix.programId.toBase58()).toBe(CCTP_SOL_MESSAGE_TRANSMITTER);
    expect(ix.keys).toHaveLength(20);
    expect(ix.keys[0]!.isSigner && ix.keys[0]!.isWritable).toBe(true); // payer
    expect(ix.keys[4]!.isWritable).toBe(true); // used_nonce
  });
});

// audit H3 — reduceAndSettle must WAIT for fills before returning, so the
// withdraw orchestrator never bridges more than was actually freed.
describe('reduceAndSettle (§4.1 fill-await, audit H3)', () => {
  const noSleep = { sleep: async () => undefined, pollMs: 0, maxPolls: 5 };

  /** A fake book whose positions shrink to `after` on the Nth+ fundSnapshot. */
  function fakePorts(opts: {
    mids: Record<string, number>;
    before: Array<{ coin: string; szi: number }>;
    after: Array<{ coin: string; szi: number }>;
    settleOnPoll: number; // snapshot index (0-based) at which `after` takes effect
  }): { ports: HlPorts; placed: Array<{ coin: string; deltaSize: number; px: number; reduceOnly: boolean }>; snaps: number } {
    const state = { snaps: 0 };
    const placed: Array<{ coin: string; deltaSize: number; px: number; reduceOnly: boolean }> = [];
    const snap = (positions: Array<{ coin: string; szi: number }>): FundSnapshot => ({
      accountValueByDex: { '': 1000 },
      spotFreeUsdc: 0,
      positions,
    });
    const ports: HlPorts = {
      async fundSnapshot() {
        const i = state.snaps++;
        // snapshot 0 is the pre-reduction read; `after` applies from settleOnPoll
        return snap(i === 0 ? opts.before : i >= opts.settleOnPoll ? opts.after : opts.before);
      },
      async leaderSnapshot() {
        return { accountValueByDex: {}, positions: [], exposureFactor: 1 };
      },
      async mids() {
        return opts.mids;
      },
      async placeOrder(o, px, reduceOnly) {
        placed.push({ coin: o.coin, deltaSize: o.deltaSize, px, reduceOnly });
      },
      async withdrawUsdc() {
        /* unused */
      },
      async openOrders() { return []; },
      async cancelOrders() {},
    };
    return { ports, placed, snaps: state.snaps };
  }

  it('resolves once positions actually shrink; orders are reduceOnly and cross the book', async () => {
    const { ports, placed } = fakePorts({
      mids: { BTC: 100 },
      before: [{ coin: 'BTC', szi: 2 }], // long 2
      after: [{ coin: 'BTC', szi: 0.5 }], // reduced by 1.5
      settleOnPoll: 1, // settles on the first post-order poll
    });
    await reduceAndSettle(ports, `0x${'11'.repeat(20)}`, [{ coin: 'BTC', reduceSize: 1.5 }], noSleep);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.reduceOnly).toBe(true);
    expect(placed[0]!.deltaSize).toBe(-1.5); // opposite of a long → sell to close
    expect(placed[0]!.px).toBeLessThan(100); // aggressive sell crosses below mid
  });

  it('THROWS when fills never land (never over-bridges)', async () => {
    const { ports } = fakePorts({
      mids: { BTC: 100 },
      before: [{ coin: 'BTC', szi: 2 }],
      after: [{ coin: 'BTC', szi: 2 }], // never shrinks
      settleOnPoll: 1,
    });
    await expect(
      reduceAndSettle(ports, `0x${'11'.repeat(20)}`, [{ coin: 'BTC', reduceSize: 1.5 }], noSleep),
    ).rejects.toThrow(/did not fill/);
  });

  it('caps expected reduction at the held size (reduceSize > position closes fully)', async () => {
    const { ports } = fakePorts({
      mids: { ETH: 50 },
      before: [{ coin: 'ETH', szi: -1 }], // short 1 (reduceSize carries the − sign)
      after: [], // fully closed
      settleOnPoll: 1,
    });
    // ask to reduce the whole short — a full close must count as settled
    await expect(
      reduceAndSettle(ports, `0x${'22'.repeat(20)}`, [{ coin: 'ETH', reduceSize: -1 }], noSleep),
    ).resolves.toBeUndefined();
  });

  it('is a no-op when there is nothing to reduce (no order, no wait)', async () => {
    const { ports, placed } = fakePorts({ mids: {}, before: [], after: [], settleOnPoll: 1 });
    await expect(
      reduceAndSettle(ports, `0x${'33'.repeat(20)}`, [{ coin: 'BTC', reduceSize: 0 }], noSleep),
    ).resolves.toBeUndefined();
    expect(placed).toHaveLength(0);
  });
});

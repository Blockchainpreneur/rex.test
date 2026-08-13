// M6.4 — CCTP attestation poller, EVM calldata, trade-leg orchestrator.

import { describe, expect, it } from 'vitest';
import { toFunctionSelector } from 'viem';
import {
  fetchAttestationV2,
  waitForAttestation,
  CCTP_DOMAIN_SOLANA,
} from '../src/fund/cctp.js';
import {
  receiveMessageCalldata,
  usdcTransferCalldata,
  depositToHlBridge,
  ensureArbGas,
  ARB_MIN_GAS_WEI,
  HL_BRIDGE2_ARBITRUM,
  type ArbClients,
} from '../src/fund/evm.js';
import { USDC_ARB } from '../src/fund/types.js';
import { runTradeLeg, type TradeLegDeps } from '../src/fund/bridge.js';
import { DepositTracker, MAX_RETRIES } from '../src/fund/index.js';
import { FundStore } from '../src/fund/store.js';

// ---------------------------------------------------------------- iris poll
describe('CCTP attestation', () => {
  const complete = {
    messages: [{ status: 'complete', message: '0xdead', attestation: '0xbeef' }],
  };

  it('returns null while pending/404, then the attestation', async () => {
    expect(await fetchAttestationV2(async () => ({ messages: [{ status: 'pending_confirmations' }] }), CCTP_DOMAIN_SOLANA, 'TX')).toBeNull();
    expect(
      await fetchAttestationV2(async () => {
        throw new Error('404');
      }, CCTP_DOMAIN_SOLANA, 'TX'),
    ).toBeNull();
    const att = await fetchAttestationV2(async (url) => {
      expect(url).toContain(`/v2/messages/${CCTP_DOMAIN_SOLANA}?transactionHash=TX`);
      return complete;
    }, CCTP_DOMAIN_SOLANA, 'TX');
    expect(att).toEqual({ message: '0xdead', attestation: '0xbeef' });
  });

  it('waitForAttestation polls then resolves; times out via injected clock', async () => {
    let calls = 0;
    let clock = 0;
    const att = await waitForAttestation(
      {
        fetchJson: async () => (++calls < 3 ? { messages: [] } : complete),
        sleep: async () => void (clock += 20_000),
        nowMs: () => clock,
      },
      'TX',
    );
    expect(att.attestation).toBe('0xbeef');
    expect(calls).toBe(3);

    clock = 0;
    await expect(
      waitForAttestation(
        {
          fetchJson: async () => ({ messages: [] }),
          sleep: async () => void (clock += 20_000),
          nowMs: () => clock,
        },
        'TX2',
        { timeoutMs: 60_000 },
      ),
    ).rejects.toThrow(/timeout/);
  });
});

// ------------------------------------------------------------ EVM calldata
describe('EVM calldata', () => {
  it('receiveMessage selector + args round-trip', () => {
    const data = receiveMessageCalldata('0x1234', '0xabcd');
    expect(data.startsWith(toFunctionSelector('receiveMessage(bytes,bytes)'))).toBe(true);
  });

  it('USDC transfer uses the canonical ERC20 selector and encodes the bridge', () => {
    const data = usdcTransferCalldata(HL_BRIDGE2_ARBITRUM as `0x${string}`, 5_000_000n);
    expect(data.startsWith('0xa9059cbb')).toBe(true); // transfer(address,uint256)
    expect(data.toLowerCase()).toContain(HL_BRIDGE2_ARBITRUM.slice(2).toLowerCase());
  });

  it('depositToHlBridge targets the USDC contract, refuses sub-5-USDC (unrecoverable)', async () => {
    const sent: Array<{ to: string; data: string }> = [];
    const clients: ArbClients = {
      address: '0x0000000000000000000000000000000000000001',
      sendTx: async (to, data) => {
        sent.push({ to, data });
        return '0xhash';
      },
      usdcBalance: async () => 0n,
      ethBalance: async () => 10n ** 18n,
      waitForReceipt: async () => ({ status: 'success' }),
    };
    await expect(depositToHlBridge(clients, 4_999_999n)).rejects.toThrow(/refusing to send/);
    expect(sent).toHaveLength(0);
    await depositToHlBridge(clients, 5_000_000n);
    expect(sent[0]!.to).toBe(USDC_ARB); // tx target = token contract, not the bridge
  });

  it('ensureArbGas throws below the min (pre-burn) and passes above it (audit M8)', async () => {
    const withEth = (wei: bigint): ArbClients => ({
      address: '0x0000000000000000000000000000000000000001',
      sendTx: async () => '0xhash',
      usdcBalance: async () => 0n,
      ethBalance: async () => wei,
      waitForReceipt: async () => ({ status: 'success' }),
    });
    // one wei under the floor → refuse (funds not yet burned)
    await expect(ensureArbGas(withEth(ARB_MIN_GAS_WEI - 1n))).rejects.toThrow(/gas too low/);
    // exactly at / above the floor → proceed
    await expect(ensureArbGas(withEth(ARB_MIN_GAS_WEI))).resolves.toBeUndefined();
    await expect(ensureArbGas(withEth(ARB_MIN_GAS_WEI + 1n))).resolves.toBeUndefined();
    // explicit override threshold is honored
    await expect(ensureArbGas(withEth(5n), 10n)).rejects.toThrow(/gas too low/);
  });
});

// ------------------------------------------------------- trade-leg pipeline
function mkLeg(over: Partial<TradeLegDeps> = {}) {
  const store = new FundStore(':memory:');
  const tracker = new DepositTracker();
  store.ensureUser('alice', 1);
  const row = tracker.register({
    userId: 'alice',
    mint: 'So11111111111111111111111111111111111111112',
    amountRaw: 300_000_000n,
    txSignature: 'DEP1',
    slot: 1,
    blockTimeMs: 1000,
  })!;
  store.insertDeposit(row);
  const alerts: string[] = [];
  const deps: TradeLegDeps = {
    tracker,
    store,
    sleep: async () => undefined,
    nowMs: () => 42,
    swapToUsdc: async () => ({ usdcUnits: 11_000_000n, sig: 'swapSig' }),
    bufferOrRelease: (u, usd) => tracker.bufferOrRelease(u, usd),
    burnOnSolana: async () => ({ burnTxSig: 'burnSig' }),
    attestAndMint: async () => ({ mintTxHash: '0xmint' }),
    hlDeposit: async () => ({ txHash: '0xdep' }),
    waitHlCredit: async () => undefined,
    onCredited: async () => undefined,
    onAlert: (_r, step) => void alerts.push(step),
    ...over,
  };
  return { deps, row, store, tracker, alerts };
}

describe('runTradeLeg', () => {
  it('happy path lands ACTIVE with every transition persisted + funded_at set', async () => {
    const { deps, row, store } = mkLeg();
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('ACTIVE');
    expect(row.tradeLeg).toBe('ACTIVE');
    // restart-view: rehydrated tracker sees the same terminal state
    const t2 = store.loadTracker();
    expect(t2.get('DEP1')!.tradeLeg).toBe('ACTIVE');
    expect(t2.get('DEP1')!.history.filter((h) => h.leg === 'trade').map((h) => h.state)).toEqual([
      'PENDING_SOL_CONFIRM',
      'SWAPPING_USDC',
      'BRIDGING_CCTP',
      'ARB_RECEIVED',
      'HL_DEPOSIT_SENT',
      'HL_CREDITED',
      'ACTIVE',
    ]);
    expect(store.getUser('alice')!.funded_at_ms).toBe(42);
  });

  it('sub-minimum USDC parks as BUFFERED — durably in the FSM — and persists the buffer', async () => {
    const { deps, row, store } = mkLeg({
      swapToUsdc: async () => ({ usdcUnits: 3_000_000n, sig: 's' }), // $3 < $5
    });
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('BUFFERED');
    // 2026-08-12 real money: leaving a buffered leg at SWAPPING_USDC made the
    // boot recovery park it as "crashed mid-swap" and the redrive re-ran
    // bufferOrRelease for USDC ALREADY buffered → phantom release → over-burn
    // (failed on-chain only because the ATA was short). BUFFERED must be a
    // durable FSM state so no recovery path can double-count it.
    expect(row.tradeLeg).toBe('BUFFERED');
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('BUFFERED');
    const buf = store.db.prepare('SELECT usdc FROM deposit_buffer WHERE user_id = ?').get('alice') as { usdc: number };
    expect(buf.usdc).toBe(3);
  });

  it('a BUFFERED leg is invisible to every recovery scan (double-count regression)', async () => {
    const { deps, row, store } = mkLeg({
      swapToUsdc: async () => ({ usdcUnits: 3_000_000n, sig: 's' }),
    });
    await runTradeLeg(deps, row, 150_000_000n);
    expect(findParkedBurnLegs(store)).toHaveLength(0);
    expect(findUnstartedTradeLegs(store)).toHaveLength(0);
    const parked = store.recoverStuckDeposits();
    expect(parked.trade).toHaveLength(0); // NOT mistaken for a mid-swap crash
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('BUFFERED');
  });

  // 2026-08-13 buffer #2 — a release folds PRIOR sub-$5 deposits into this leg's
  // burn. The durable buffer must hold `prior` through the whole burn window
  // (crash-safe), and be zeroed ONLY once the burn is proven committed — else a
  // crash mid-burn re-buffers just this leg's swap and orphans the prior USDC.
  function seedPriorAndRegisterDep2(over: Partial<TradeLegDeps>) {
    const fx = mkLeg(over);
    fx.tracker.setBufferedUsdc('alice', 3); // a prior BUFFERED deposit (3 USDC)
    fx.store.saveBuffer('alice', 3);
    const dep2 = fx.tracker.register({
      userId: 'alice',
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 300_000_000n,
      txSignature: 'DEP2',
      slot: 2,
      blockTimeMs: 2000,
    })!;
    fx.store.insertDeposit(dep2);
    return { ...fx, dep2 };
  }
  const onDiskBuffer = (store: FundStore) =>
    (store.db.prepare('SELECT usdc FROM deposit_buffer WHERE user_id = ?').get('alice') as { usdc: number } | undefined)
      ?.usdc ?? 0;

  it('release keeps PRIOR accumulation on-disk through the burn window (crash-durable)', async () => {
    let bufDuringBurn = -1;
    const { deps, store, dep2 } = seedPriorAndRegisterDep2({
      swapToUsdc: async () => ({ usdcUnits: 3_000_000n, sig: 's2' }), // 3 + prior 3 = 6 ≥ 5 → release
      burnOnSolana: async () => {
        // this fires DURING the burn window — the moment a crash would strike
        bufDuringBurn = onDiskBuffer(store);
        throw new Error('burn never confirmed (crash window)');
      },
    });
    const out = await runTradeLeg(deps, dep2, 150_000_000n);
    expect(out).toBe('ALERT');
    // The prior 3 USDC is STILL represented on-disk (old code persisted 0 here →
    // a crash orphaned it). The parked-at-burn redrive re-adds this leg's swap.
    expect(bufDuringBurn).toBe(3);
    expect(onDiskBuffer(store)).toBe(3);
  });

  it('release zeroes the durable buffer ONLY once the burn commits', async () => {
    const { deps, store, dep2 } = seedPriorAndRegisterDep2({
      swapToUsdc: async () => ({ usdcUnits: 3_000_000n, sig: 's2' }), // release 6, burn succeeds (default)
    });
    const out = await runTradeLeg(deps, dep2, 150_000_000n);
    expect(out).toBe('ACTIVE');
    expect(onDiskBuffer(store)).toBe(0); // spent — zeroed at runFromAttestation
  });

  it('a flaky step retries with backoff and still completes', async () => {
    let tries = 0;
    const { deps, row } = mkLeg({
      burnOnSolana: async () => {
        if (++tries < 3) throw new Error('rpc blip');
        return { burnTxSig: 'burnSig' };
      },
    });
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('ACTIVE');
    expect(row.retries).toBe(2);
  });

  it(`a persistently failing step parks the leg in ALERT after ${MAX_RETRIES} tries`, async () => {
    const { deps, row, alerts, store } = mkLeg({
      attestAndMint: async () => {
        throw new Error('iris down');
      },
    });
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('ALERT');
    expect(row.tradeLeg).toBe('ALERT');
    expect(alerts).toEqual(['attestAndMint']);
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('ALERT');
  });

  it('§2.5 v2 — the gasFromUsdc slice reduces what is burned/credited, never the swap', async () => {
    const burned: bigint[] = [];
    const credited: bigint[] = [];
    const { deps, row } = mkLeg({
      gasFromUsdc: async (_r, units) => {
        expect(units).toBe(11_000_000n); // sized on the FULL swap output
        return 2_500_000n;
      },
      burnOnSolana: async (_r, units) => {
        burned.push(units);
        return { burnTxSig: 'burnSig' };
      },
      onCredited: async (_r, units) => void credited.push(units),
    });
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('ACTIVE');
    expect(burned).toEqual([8_500_000n]); // 11 − 2.5 gas — still ≥ the 5 USDC HL min
    expect(credited).toEqual([8_500_000n]); // shares issued on what actually bridged
  });

  it('resume mode NEVER re-swaps: starts at gas/burn with the known USDC', async () => {
    let swaps = 0;
    const { deps, row, store, tracker } = mkLeg({
      swapToUsdc: async () => {
        swaps++;
        return { usdcUnits: 11_000_000n, sig: 'swapSig' };
      },
      burnOnSolana: async () => {
        throw new Error('no gas');
      },
    });
    // Park it exactly like the 2026-08-11 incident: swap done, burn dead.
    expect(await runTradeLeg(deps, row, 150_000_000n)).toBe('ALERT');
    expect(swaps).toBe(1);
    // Redrive: reset under guard, then resume with the swap's known output.
    tracker.resetTradeToSwapped('DEP1', 43);
    store.updateDeposit(row, row.history.at(-1));
    deps.burnOnSolana = async () => ({ burnTxSig: 'burnSig2' });
    const out = await runTradeLeg(deps, row, 0n, { swappedUsdcUnits: 11_000_000n });
    expect(out).toBe('ACTIVE');
    expect(swaps).toBe(1); // the swap seam was NEVER re-entered
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('ACTIVE');
  });
});

// ------------------------------------------------------------- redrive scan
import {
  findParkedBurnLegs,
  redriveParkedTradeLegs,
  findUnstartedTradeLegs,
  redriveUnstartedTradeLegs,
  findPreSwapAlertLegs,
  redrivePreSwapTradeLegs,
  redriveUnvaluedDeposits,
} from '../src/fund/redrive.js';
import type { DepositRow } from '../src/fund/deposits.js';

function parkAtBurn() {
  const fixtures = mkLeg({
    burnOnSolana: async () => {
      throw new Error('arb_ops gas too low');
    },
  });
  return fixtures;
}

describe('redrive — parked-at-burn recovery', () => {
  it('finds ONLY swap-done/burn-never-fired ALERT legs', async () => {
    const { deps, row, store } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n);
    const found = findParkedBurnLegs(store);
    expect(found).toHaveLength(1);
    expect(found[0]!.txSignature).toBe('DEP1');
    expect(found[0]!.swapSig).toBe('swapSig');
  });

  it('a leg that parked AFTER the burn is never a candidate (no double-bridge)', async () => {
    const { deps, row, store } = mkLeg({
      attestAndMint: async () => {
        throw new Error('iris down');
      },
    });
    await runTradeLeg(deps, row, 150_000_000n); // parks with BRIDGING_CCTP fired
    expect(findParkedBurnLegs(store)).toHaveLength(0);
  });

  it('redrives to ACTIVE via resume, marks done, and is idempotent', async () => {
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n);
    deps.burnOnSolana = async () => ({ burnTxSig: 'burnSig2' }); // gas now available
    let legRuns = 0;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async () => 0n,
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 11_000_000n,
      runLeg: (r: typeof row, units: bigint) => {
        legRuns++;
        return runTradeLeg(deps, r, 0n, { swappedUsdcUnits: units });
      },
    };
    expect(await redriveParkedTradeLegs(rd)).toBe(1);
    expect(store.getKv('trade_redrive:DEP1')).toBe('done');
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('ACTIVE');
    // second pass: nothing to do (done marker + no longer ALERT)
    expect(await redriveParkedTradeLegs(rd)).toBe(0);
    expect(legRuns).toBe(1);
  });

  it('a LANDED burn with a lost confirm resumes at the ATTESTATION — never re-burns', async () => {
    // 2026-08-11 real-money incident: the burn broadcast, landed, and the
    // confirm died — the ATA read 0 and the leg parked with no burn sig in the
    // FSM. The burn_sent intent + on-chain verification resume the leg at the
    // attestation with the tx's actual burned amount.
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n); // parks at burn
    store.setKv('burn_sent:DEP1', '5exXBurnSig');
    const burns: unknown[] = [];
    const attested: string[] = [];
    deps.burnOnSolana = async () => {
      burns.push(1);
      return { burnTxSig: 'never' };
    };
    deps.attestAndMint = async (sig) => {
      attested.push(sig);
      return { mintTxHash: '0xmint2' };
    };
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async (sig: string) => (sig === '5exXBurnSig' ? 5_704_985n : 0n),
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 0n, // the burn took everything
      runLeg: (r: typeof row, units: bigint, burnTxSig?: string) =>
        runTradeLeg(deps, r, 0n, { swappedUsdcUnits: units, burnTxSig }),
    };
    expect(await redriveParkedTradeLegs(rd)).toBe(1);
    expect(burns).toHaveLength(0); // NEVER re-burned
    expect(attested).toEqual(['5exXBurnSig']); // resumed at the attestation with the real sig
    expect(store.getKv('trade_redrive:DEP1')).toBe('done');
    const t2 = store.loadTracker().get('DEP1')!;
    expect(t2.tradeLeg).toBe('ACTIVE');
  });

  it('a PROVEN never-landed burn intent falls back to the normal re-burn path', async () => {
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n);
    store.setKv('burn_sent:DEP1', 'droppedSig');
    const burned: bigint[] = [];
    deps.burnOnSolana = async (_r, units) => {
      burned.push(units);
      return { burnTxSig: 'b3' };
    };
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async () => 0n, // proven: nothing ever left the ATA
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 11_000_000n, // funds still here
      runLeg: (r: typeof row, units: bigint, burnTxSig?: string) =>
        runTradeLeg(deps, r, 0n, { swappedUsdcUnits: units, burnTxSig }),
    };
    expect(await redriveParkedTradeLegs(rd)).toBe(1);
    expect(burned).toEqual([11_000_000n]); // safe: burns only what the ATA holds
    expect(store.getKv('burn_sent:DEP1')).toBe(''); // intent cleared
  });

  it('a PRIOR gas spend is never double-charged on resume (units = held + spent)', async () => {
    // 2026-08-11 real-money regression: the live ATA was already net of a
    // previous attempt's 2.05 gas spend; the leg's gas step subtracted the
    // sticky 2.05 AGAIN → 3.65 "buffered" while 5.70 actually sat in the ATA.
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n); // parks at burn, swap = 11.0
    store.setKv('gas_topup_usdc:DEP1', '2050301:gasSig'); // prior gas spend recorded
    const burned: bigint[] = [];
    deps.gasFromUsdc = async () => 2_050_301n; // sticky replay of that spend
    deps.burnOnSolana = async (_r, units) => {
      burned.push(units);
      return { burnTxSig: 'b2' };
    };
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async () => 0n,
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 8_949_699n, // live ATA, ALREADY net of the gas
      runLeg: (r: typeof row, units: bigint) => runTradeLeg(deps, r, 0n, { swappedUsdcUnits: units }),
    };
    expect(await redriveParkedTradeLegs(rd)).toBe(1);
    expect(burned).toEqual([8_949_699n]); // burns EXACTLY what the ATA holds
  });

  it('floors the resume amount to the LIVE ATA balance and respects max attempts', async () => {
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n);
    const seen: bigint[] = [];
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async () => 0n,
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 9_000_000n, // ATA holds less than the swap said
      runLeg: async (_r: typeof row, units: bigint) => {
        seen.push(units);
        return 'ALERT' as const;
      },
      maxAttempts: 2,
    };
    await redriveParkedTradeLegs(rd);
    expect(seen).toEqual([11_000_000n < 9_000_000n ? 11_000_000n : 9_000_000n]);
    await redriveParkedTradeLegs(rd); // attempt 2
    expect(await redriveParkedTradeLegs(rd)).toBe(0); // attempt budget exhausted
    expect(seen).toHaveLength(2);
    expect(store.getKv('trade_redrive:DEP1')).toBe('n:2');
  });
});

describe('redrive — never-started trade legs (crash before the first FSM advance)', () => {
  // 2026-08-11 real money: 3.079 SOL deposit 5TEZ… — capture landed, rex leg
  // settled, then an operator restart killed the process BEFORE runTradeLeg's
  // first advance. The row sits at trade=PENDING_SOL_CONFIRM forever: the
  // watcher dedups the sig, and the parked-at-burn scan only sees ALERT legs.
  function unstarted(lamports = '1539182240') {
    const fx = mkLeg();
    fx.tracker.advanceRex('DEP1', 'SWAPPING_REX', 10, null);
    fx.tracker.advanceRex('DEP1', 'REX_SETTLED', 11, 'rexSwapSig');
    fx.store.updateDeposit(fx.row, fx.row.history.at(-1));
    fx.store.setKv('trade_lamports:DEP1', lamports);
    return fx;
  }

  it('finds settled-rex rows with recorded lamports and zero trade progress', () => {
    const { store } = unstarted();
    const found = findUnstartedTradeLegs(store);
    expect(found).toHaveLength(1);
    expect(found[0]!.txSignature).toBe('DEP1');
    expect(found[0]!.tradeLamports).toBe(1_539_182_240n);
  });

  it('excludes rex-only-era rows (lamports 0) and legs that already started', async () => {
    const zero = unstarted('0');
    expect(findUnstartedTradeLegs(zero.store)).toHaveLength(0);
    const started = unstarted();
    await runTradeLeg(started.deps, started.row, 150_000_000n); // leg ran → transitions exist
    expect(findUnstartedTradeLegs(started.store)).toHaveLength(0);
  });

  it('runs the FULL leg from the start, marks done, and is idempotent', async () => {
    const { deps, store, tracker } = unstarted();
    let runs = 0;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: (r: DepositRow, lamports: bigint) => {
        runs++;
        expect(lamports).toBe(1_539_182_240n);
        return runTradeLeg(deps, r, lamports);
      },
    };
    expect(await redriveUnstartedTradeLegs(rd)).toBe(1);
    expect(store.getKv('trade_start:DEP1')).toBe('done');
    expect(store.loadTracker().get('DEP1')!.tradeLeg).toBe('ACTIVE');
    expect(await redriveUnstartedTradeLegs(rd)).toBe(0); // done marker + no longer PENDING
    expect(runs).toBe(1);
  });

  it('floors the run to the LIVE balance minus fee headroom (fees ate the float)', async () => {
    // Live 2026-08-12: solOps held 1,536,376,802 — ~3M lamports UNDER the
    // recorded principal because sends pay fees from the same wallet. A strict
    // `held < principal` guard blocks forever; the correct move is to run with
    // what is actually there (the shortfall is fees already spent).
    const { deps, store, tracker } = unstarted();
    const seen: bigint[] = [];
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => 1_536_376_802n,
      runLegFromStart: (r: DepositRow, lamports: bigint) => {
        seen.push(lamports);
        return runTradeLeg(deps, r, lamports);
      },
    };
    expect(await redriveUnstartedTradeLegs(rd)).toBe(1);
    expect(seen).toEqual([1_536_376_802n - 5_000_000n]); // live balance − headroom
    expect(store.getKv('trade_start:DEP1')).toBe('done');
  });

  it('a dust-level sol-ops balance blocks NON-stickily', async () => {
    const { deps, store, tracker } = unstarted();
    let balance = 100n; // way short — nothing meaningful to run
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => balance,
      runLegFromStart: (r: DepositRow, lamports: bigint) => runTradeLeg(deps, r, lamports),
    };
    expect(await redriveUnstartedTradeLegs(rd)).toBe(0);
    expect(store.getKv('trade_start:DEP1')).toBe('blocked:insufficient_sol_ops');
    balance = 2_000_000_000n; // funds arrive → next scan proceeds with the full principal
    expect(await redriveUnstartedTradeLegs(rd)).toBe(1);
    expect(store.getKv('trade_start:DEP1')).toBe('done');
  });

  it('a failing run consumes the attempt budget and stops at max', async () => {
    const { store, tracker } = unstarted();
    let runs = 0;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: async () => {
        runs++;
        return 'ALERT' as const;
      },
      maxAttempts: 2,
    };
    await redriveUnstartedTradeLegs(rd);
    await redriveUnstartedTradeLegs(rd);
    expect(await redriveUnstartedTradeLegs(rd)).toBe(0);
    expect(runs).toBe(2);
    expect(store.getKv('trade_start:DEP1')).toBe('n:2');
  });

  // 2026-08-13 Round-3: a redrive leg and a live poll leg for the SAME user both
  // mutate the shared per-user sub-$5 buffer cell. When a same-user leg is in
  // flight (tryAcquireUser returns false), the scan must SKIP without consuming
  // an attempt — and never release a slot it did not acquire.
  it('skips a candidate whose USER has a leg in flight, without consuming an attempt', async () => {
    const { store, tracker } = unstarted();
    let runs = 0;
    let releases = 0;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => 2_000_000_000n,
      tryAcquireUser: (userId: string) => userId !== 'alice', // alice's buffer is held → busy
      releaseUser: () => {
        releases++;
      },
      runLegFromStart: async () => {
        runs++;
        return 'ACTIVE' as const;
      },
    };
    expect(await redriveUnstartedTradeLegs(rd)).toBe(0);
    expect(runs).toBe(0); // never launched a second same-user leg
    expect(releases).toBe(0); // never released a slot it did not acquire
    expect(store.getKv('trade_start:DEP1')).toBeNull(); // NO attempt burned — retried next pass
  });

  it('acquires the per-user slot, holds it across the leg, and RELEASES it even on a throw', async () => {
    const { store, tracker } = unstarted();
    const held = new Set<string>();
    let sawHeldDuringLeg = false;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      solOpsLamports: async () => 2_000_000_000n,
      tryAcquireUser: (u: string) => {
        if (held.has(u)) return false;
        held.add(u);
        return true;
      },
      releaseUser: (u: string) => void held.delete(u),
      runLegFromStart: async () => {
        sawHeldDuringLeg = held.has('alice'); // slot must be held WHILE the leg runs
        throw new Error('leg blew up mid-flight');
      },
    };
    await redriveUnstartedTradeLegs(rd);
    expect(sawHeldDuringLeg).toBe(true); // held across the whole candidate
    expect(held.size).toBe(0); // released in finally — even though the leg threw
  });

  // redrive #3: a swap that BROADCAST but crashed before the SWAPPING_USDC
  // advance leaves the unstarted shape WITH a `swap_sent` marker. The from-start
  // path must NEVER re-swap it — verify the broadcast on-chain first.
  describe('swap_sent broadcast marker (never double-swaps the principal)', () => {
    const SWAP_SIG = '3zK9Broadcast1butCrashedBeforeAdvanceXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXaaaa';

    it('PROVEN LANDED → folds into parked-at-burn, never re-runs from start', async () => {
      const { store, tracker } = unstarted();
      store.setKv('swap_sent:DEP1', SWAP_SIG);
      let fromStartRuns = 0;
      const n = await redriveUnstartedTradeLegs({
        store,
        tracker,
        nowMs: () => 99,
        solOpsLamports: async () => 2_000_000_000n,
        swappedUsdcBySig: async (): Promise<bigint | null> => 5_000_000n, // the broadcast landed
        runLegFromStart: async () => {
          fromStartRuns++;
          return 'ACTIVE' as const;
        },
      });
      expect(n).toBe(1);
      expect(fromStartRuns).toBe(0); // NEVER re-swapped the principal
      expect(store.getKv('trade_start:DEP1')).toBe('done');
      const parked = findParkedBurnLegs(store);
      expect(parked).toHaveLength(1);
      expect(parked[0]!.swapSig).toBe(SWAP_SIG); // burn scan resumes with the exact delta
    });

    it('UNREADABLE broadcast → blocks NON-stickily (never guesses with money)', async () => {
      const { store, tracker } = unstarted();
      store.setKv('swap_sent:DEP1', SWAP_SIG);
      let fromStartRuns = 0;
      const n = await redriveUnstartedTradeLegs({
        store,
        tracker,
        nowMs: () => 99,
        solOpsLamports: async () => 2_000_000_000n,
        swappedUsdcBySig: async (): Promise<bigint | null> => null, // unreadable → unknown
        runLegFromStart: async () => {
          fromStartRuns++;
          return 'ACTIVE' as const;
        },
      });
      expect(n).toBe(0);
      expect(fromStartRuns).toBe(0);
      expect(store.getKv('trade_start:DEP1')).toBe('blocked:swap_read_failed'); // non-sticky
    });

    it('PROVEN never landed (0 USDC) → falls through to a legitimate from-start re-run', async () => {
      const { deps, store, tracker } = unstarted();
      store.setKv('swap_sent:DEP1', SWAP_SIG);
      const seen: bigint[] = [];
      const n = await redriveUnstartedTradeLegs({
        store,
        tracker,
        nowMs: () => 99,
        solOpsLamports: async () => 2_000_000_000n,
        swappedUsdcBySig: async (): Promise<bigint | null> => 0n, // found, produced no USDC
        runLegFromStart: (r: DepositRow, lamports: bigint) => {
          seen.push(lamports);
          return runTradeLeg(deps, r, lamports);
        },
      });
      expect(n).toBe(1);
      expect(seen).toEqual([1_539_182_240n]); // full principal — the SOL never left
      expect(store.getKv('trade_start:DEP1')).toBe('done');
    });
  });
});

describe('redrive — pre-swap ALERT legs (swap failed before recording a transition hash)', () => {
  // 2026-08-12 real money: deposit 2Hxcyb… arrived DURING an operator restart;
  // swapToUsdc threw (expired blockhash), the leg parked PENDING→ALERT with no
  // SWAPPING_USDC transition. Invisible to the parked-at-burn scan (needs a
  // swap-with-hash) AND to the unstarted scan (needs PENDING state).
  const FAILED_SIG = '2w2WrJx6YKXwnPu9cGZ5WyrvJZx6F26rgJwdzQw3tG3i8Sft3HxxsFP3eB3eTontC4qgp8wj4aaaa';
  function preswap(withAlertSig = true) {
    const fx = mkLeg();
    fx.tracker.advanceRex('DEP1', 'SWAPPING_REX', 10, null);
    fx.tracker.advanceRex('DEP1', 'REX_SETTLED', 11, 'rexSwapSig');
    fx.tracker.advance('DEP1', 'ALERT', 12, null);
    fx.store.updateDeposit(fx.row, fx.row.history.at(-1));
    fx.store.setKv('trade_lamports:DEP1', '49998000');
    if (withAlertSig) fx.store.setKv('trade_alert:DEP1', `swapToUsdc: swap ${FAILED_SIG}`);
    return fx;
  }

  it('finds the shape and extracts the failed swap sig from the alert reason', () => {
    const { store } = preswap();
    const found = findPreSwapAlertLegs(store);
    expect(found).toHaveLength(1);
    expect(found[0]!.tradeLamports).toBe(49_998_000n);
    expect(found[0]!.failedSwapSig).toBe(FAILED_SIG);
  });

  it('excludes legs with a burn intent — money may be past the swap', () => {
    const { store } = preswap();
    store.setKv('burn_sent:DEP1', 'someBurnSig');
    expect(findPreSwapAlertLegs(store)).toHaveLength(0);
  });

  // redrive #7: the reason must be anchored on the `swap <sig>` token. A bare
  // base58 blob elsewhere in a future error body must NOT be mistaken for the
  // failed-swap sig (that would prove-swap the WRONG tx and skip a real re-swap).
  it('does NOT latch a base58 blob that is not the `swap <sig>` token → null (from-start)', () => {
    const { store } = preswap(false);
    // an unrelated 64+ base58 run, but never preceded by "swap "
    store.setKv('trade_alert:DEP1', `deposit ${FAILED_SIG} rejected by upstream router`);
    const found = findPreSwapAlertLegs(store);
    expect(found).toHaveLength(1);
    expect(found[0]!.failedSwapSig).toBeNull(); // no spurious prove-swap
  });

  it('failed swap PROVEN LANDED → repairs into the parked-at-burn shape (never re-swaps)', async () => {
    const { store, tracker } = preswap();
    let fromStartRuns = 0;
    const n = await redrivePreSwapTradeLegs({
      store,
      tracker,
      nowMs: () => 99,
      swappedUsdcBySig: async () => 5_000_000n, // the "failed" swap actually produced 5 USDC
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: async () => {
        fromStartRuns++;
        return 'ACTIVE' as const;
      },
    });
    expect(n).toBe(1);
    expect(fromStartRuns).toBe(0); // NEVER re-swapped
    expect(store.getKv('trade_preswap:DEP1')).toBe('done');
    // now the burn scan owns it: swap-with-hash transition exists, leg still ALERT
    const parked = findParkedBurnLegs(store);
    expect(parked).toHaveLength(1);
    expect(parked[0]!.swapSig).toBe(FAILED_SIG);
  });

  it('failed swap proven NEVER landed → re-runs the FULL leg with the recorded principal', async () => {
    const { deps, store, tracker } = preswap();
    const seen: bigint[] = [];
    const n = await redrivePreSwapTradeLegs({
      store,
      tracker,
      nowMs: () => 99,
      swappedUsdcBySig: async () => 0n,
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: (r, lamports) => {
        seen.push(lamports);
        return runTradeLeg(deps, r, lamports);
      },
    });
    expect(n).toBe(1);
    expect(seen).toEqual([49_998_000n]);
    expect(store.getKv('trade_preswap:DEP1')).toBe('done');
    expect(store.loadTracker().get('DEP1')!.tradeLeg).not.toBe('ALERT');
  });

  it('an unverifiable swap read blocks NON-stickily (never guesses with money)', async () => {
    const { store, tracker } = preswap();
    let fail = true;
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      swappedUsdcBySig: async () => {
        if (fail) throw new Error('rpc down');
        return 0n;
      },
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: async () => 'BUFFERED' as const,
    };
    expect(await redrivePreSwapTradeLegs(rd)).toBe(0);
    expect(store.getKv('trade_preswap:DEP1')).toBe('blocked:swap_read_failed');
    fail = false; // RPC back → next scan verifies (0n = never landed) and re-runs
    expect(await redrivePreSwapTradeLegs(rd)).toBe(1);
    expect(store.getKv('trade_preswap:DEP1')).toBe('done');
  });
});

describe('M6.37 audit — recovery reads never re-spend on a tx-not-found (double-spend guard)', () => {
  it('parked-burn scan BLOCKS (never re-burns) when the burn-intent tx is UNREADABLE (null)', async () => {
    // 2026-08-12 CRITICAL: usdcDeltaOfTx returned 0n on tx-not-found; the read
    // conn is `finalized` while sends confirm at `confirmed`, so a just-landed
    // burn reads absent for ~30-45s → the scan cleared the intent and re-burned
    // with another leg's co-resident USDC. null now means "unknown → block".
    const { deps, row, store, tracker } = parkAtBurn();
    await runTradeLeg(deps, row, 150_000_000n);
    store.setKv('burn_sent:DEP1', 'someLandedButUnindexedBurnSig');
    let burns = 0;
    deps.burnOnSolana = async () => {
      burns++;
      return { burnTxSig: 'x' };
    };
    const rd = {
      store,
      tracker,
      nowMs: () => 99,
      burnedUsdcOfTx: async (): Promise<bigint | null> => null, // tx not found / unreadable
      swappedUsdc: async () => 11_000_000n,
      usdcAtaBalance: async () => 11_000_000n,
      runLeg: (r: DepositRow, units: bigint, burnTxSig?: string) =>
        runTradeLeg(deps, r, 0n, { swappedUsdcUnits: units, burnTxSig }),
    };
    expect(await redriveParkedTradeLegs(rd)).toBe(0);
    expect(burns).toBe(0); // NEVER re-burned on an unreadable intent
    expect(store.getKv('trade_redrive:DEP1')).toBe('blocked:burn_read_failed');
    expect(store.getKv('burn_sent:DEP1')).toBe('someLandedButUnindexedBurnSig'); // pointer preserved
    // intent still intact → once the tx indexes (found, >0), the next scan resumes
    rd.burnedUsdcOfTx = async () => 11_000_000n;
    expect(await redriveParkedTradeLegs(rd)).toBe(1);
  });

  it('pre-swap scan BLOCKS (never re-swaps) when the failed-swap tx is UNREADABLE (null)', async () => {
    const FAILED = '2w2WrJx6YKXwnPu9cGZ5WyrvJZx6F26rgJwdzQw3tG3i8Sft3HxxsFP3eB3eTontC4qgp8wj4bbbb';
    const fx = mkLeg();
    fx.tracker.advanceRex('DEP1', 'SWAPPING_REX', 10, null);
    fx.tracker.advanceRex('DEP1', 'REX_SETTLED', 11, 'rexSwapSig');
    fx.tracker.advance('DEP1', 'ALERT', 12, null);
    fx.store.updateDeposit(fx.row, fx.row.history.at(-1));
    fx.store.setKv('trade_lamports:DEP1', '49998000');
    fx.store.setKv('trade_alert:DEP1', `swapToUsdc: swap ${FAILED}`);
    let fromStart = 0;
    const rd = {
      store: fx.store,
      tracker: fx.tracker,
      nowMs: () => 99,
      swappedUsdcBySig: async (): Promise<bigint | null> => null, // unreadable — NOT proof of never-landed
      solOpsLamports: async () => 2_000_000_000n,
      runLegFromStart: async () => {
        fromStart++;
        return 'ACTIVE' as const;
      },
    };
    expect(await redrivePreSwapTradeLegs(rd)).toBe(0);
    expect(fromStart).toBe(0); // did NOT re-swap a principal whose swap may have landed
    expect(fx.store.getKv('trade_preswap:DEP1')).toBe('blocked:swap_read_failed');
    // a FOUND-but-failed swap (0n) is still safe to re-run
    rd.swappedUsdcBySig = async () => 0n;
    expect(await redrivePreSwapTradeLegs(rd)).toBe(1);
    expect(fromStart).toBe(1);
  });
});

describe('M6.37 audit — accumulated buffer survives a failed release-burn (no vanish)', () => {
  it('restores the PRIOR buffer when the release burn fails, so earlier deposits are not lost', async () => {
    // Leg swaps $4; user already had $3 buffered → release $7; burn fails (gas
    // outage) → ALERT. The $3 must remain buffered (it never left the ATA), not
    // vanish from every ledger surface.
    const { deps, row, store, tracker } = mkLeg({
      swapToUsdc: async () => ({ usdcUnits: 4_000_000n, sig: 's' }), // $4 this leg
      burnOnSolana: async () => {
        throw new Error('arb gas outage');
      },
    });
    tracker.bufferOrRelease(row.userId, 3); // prior $3 accumulated (still < $5, buffered)
    store.saveBuffer(row.userId, tracker.bufferedUsdc(row.userId));
    const out = await runTradeLeg(deps, row, 150_000_000n);
    expect(out).toBe('ALERT');
    // buffer restored to the PRIOR $3 (not 0) — the release was undone
    expect(tracker.bufferedUsdc(row.userId)).toBeCloseTo(3, 9);
    const persisted = store.db
      .prepare('SELECT usdc FROM deposit_buffer WHERE user_id = ?')
      .get(row.userId) as { usdc: number } | undefined;
    expect(persisted?.usdc).toBeCloseTo(3, 9);
  });
});

describe('redrive — un-valued deposits (transient at-confirmation valuation failure)', () => {
  // 2026-08-13: onDeposit's SOL valuation (pyth.solUsdAt) threw on a transient
  // Hermes/RPC hiccup and bare-returned, leaving the row PENDING. The watcher had
  // already advanced its cursor and dedups the sig, so onDeposit was NEVER
  // re-invoked → the deposit's SOL was stranded forever. A `deposit_unvalued:`
  // marker + this scan close it.
  function mkUnvalued() {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    store.ensureUser('alice', 1);
    const row = tracker.register({
      userId: 'alice',
      mint: 'So11111111111111111111111111111111111111112',
      amountRaw: 300_000_000n,
      txSignature: 'DEP1',
      slot: 1,
      blockTimeMs: 1000,
    })!;
    store.insertDeposit(row);
    store.setKv('deposit_unvalued:DEP1', '1000'); // parked at PENDING by a failed valuation
    return { store, tracker, row };
  }

  it('re-drives a stranded PENDING deposit and clears the marker once it advances', async () => {
    const { store, tracker } = mkUnvalued();
    let drives = 0;
    const n = await redriveUnvaluedDeposits({
      store,
      tracker,
      redriveDeposit: async (row) => {
        drives++;
        tracker.advanceRex(row.txSignature, 'SWAPPING_REX', 2000, null); // valuation succeeded → captures
      },
    });
    expect(drives).toBe(1);
    expect(n).toBe(1);
    expect(store.getKv('deposit_unvalued:DEP1')).toBe(''); // cleared
  });

  it('keeps the marker when the valuation fails AGAIN (row stays PENDING)', async () => {
    const { store, tracker } = mkUnvalued();
    const n = await redriveUnvaluedDeposits({
      store,
      tracker,
      // onDeposit re-fails Pyth → leaves PENDING and re-writes its own marker
      redriveDeposit: async (row) => void store.setKv(`deposit_unvalued:${row.txSignature}`, '1000'),
    });
    expect(n).toBe(0);
    expect(store.getKv('deposit_unvalued:DEP1')).toBe('1000'); // still queued for the next pass
  });

  it('drops a STALE marker for a row that already advanced (never re-drives it)', async () => {
    const { store, tracker } = mkUnvalued();
    tracker.advanceRex('DEP1', 'SWAPPING_REX', 1500, null); // it captured after the marker was written
    let drives = 0;
    const n = await redriveUnvaluedDeposits({ store, tracker, redriveDeposit: async () => void drives++ });
    expect(drives).toBe(0);
    expect(n).toBe(0);
    expect(store.getKv('deposit_unvalued:DEP1')).toBe(''); // stale marker dropped
  });

  it('skips a sig whose capture is already in flight (capturing marker / leg lock)', async () => {
    const { store, tracker } = mkUnvalued();
    store.setKv('capturing:DEP1', '1');
    let drives = 0;
    await redriveUnvaluedDeposits({ store, tracker, redriveDeposit: async () => void drives++ });
    expect(drives).toBe(0); // never double-drives an in-flight capture
    expect(store.getKv('deposit_unvalued:DEP1')).toBe('1000'); // untouched, retried next pass

    let drives2 = 0;
    store.setKv('capturing:DEP1', ''); // capture window cleared
    await redriveUnvaluedDeposits({
      store,
      tracker,
      isLegRunning: (sig) => sig === 'DEP1', // but a leg lock still holds it
      redriveDeposit: async () => void drives2++,
    });
    expect(drives2).toBe(0);
  });

  it('skips a busy USER (a concurrent same-user leg holds the shared buffer)', async () => {
    const { store, tracker } = mkUnvalued();
    let drives = 0;
    let releases = 0;
    await redriveUnvaluedDeposits({
      store,
      tracker,
      tryAcquireUser: () => false, // alice has a live/redrive leg in flight
      releaseUser: () => {
        releases++;
      },
      redriveDeposit: async () => void drives++,
    });
    expect(drives).toBe(0); // never launches onDeposit against a busy user's buffer
    expect(releases).toBe(0); // never released a slot it did not acquire
    expect(store.getKv('deposit_unvalued:DEP1')).toBe('1000'); // untouched, retried next pass
  });
});

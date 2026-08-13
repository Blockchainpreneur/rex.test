// PRD-MAINNET M6 — the fund operator: wires watcher → split → legs →
// ledger → mirror → epochs → withdrawals over the live adapters, and feeds
// the route deps with cached market state.
//
// Arming model (fail-closed, per CLAUDE.md):
//   - Routes serve whenever this module is registered (read-only state).
//   - Money loops start ONLY when MAINNET_ARMED and the required key files
//     exist; each subsystem arms independently and logs what stayed off.
//   - The CCTP trade leg additionally requires FUND_CCTP_READY=1 — its live
//     burn adapters land in M6.9; until then trade halves stay PENDING (a
//     deposit is never routed into a path that cannot complete: retries
//     would just burn to ALERT).
import fs from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { FUND_DB_ABS_PATH, MAINNET_ARMED, MAINNET_KEY_PATHS } from './config.js';
import { ENV } from '../env.js';
import { FundStore } from './store.js';
import { FundLedger } from './shares.js';
import { DepositTracker, type DepositRow } from './deposits.js';
import { WithdrawQueue } from './deposits.js';
import { depositAddress } from './hd.js';
import { pollDepositAddress, Web3ChainReader, SOL_MINT } from './watcher.js';
import { PythOracle } from './pyth.js';
import { JupiterClient } from './jupiter.js';
import { defaultJsonFetch } from './pyth.js';
import {
  discoverPoolVaults,
  httpRpcJson,
  readPoolReserves,
  reserveUsdSolSide,
  spotUsdPerRex,
  type PoolVaults,
} from './pumpswap.js';
import { executeTwapBuy } from './twapExec.js';
import { depositCapUsd } from './twap.js';
import { signSendAndAccount, swapSolToUsdc, swapUsdcToSol } from './swapSend.js';
import { captureSolDeposit, REX_LEG_FEE_RESERVE_LAMPORTS } from './sweep.js';

// HIGH-4 — a deposit too small to leave a spendable REX principal after the fee
// reserve, if captured, would strand the swept SOL in the vault (parked ALERT).
// Gate it BEFORE capture so the SOL stays on the user's own HD address. Default
// 0.008 SOL ≈ reserve (0.006) + sweep-fee/rent headroom; env-overridable.
const MIN_DEPOSIT_LAMPORTS = BigInt(process.env.FUND_MIN_DEPOSIT_LAMPORTS ?? '8000000');
import { depositKeypair } from './hd.js';
import { runTradeLeg, type TradeLegDeps } from './bridge.js';
import { burnUsdcToArbitrum, receiveMessageIx } from './cctpSolana.js';
import { burnUsdcToSolana } from './cctpEvm.js';
import { waitForAttestation, CCTP_DOMAIN_ARBITRUM } from './cctp.js';
import { arbClients, mintOnArbitrum, depositToHlBridge, ensureArbGas, ARB_MIN_GAS_WEI } from './evm.js';
import { ataClassic, USDC_MINT_PK } from './sweep.js';
import { equityTotal } from './shares.js';
import { USDC_ARB } from './types.js';
import { REX_MINT_MAINNET, USDC_SOL_MINT, FUND_SPLIT, REX_BASE } from './types.js';
import { navPerShare } from './shares.js';
import { TwapSampler, runWeeklyEpoch, halfDayEpochId } from './epochJob.js';
import {
  sweepPlatformRex,
  debitTreasuryForSweep,
  reconcileFeeDebits,
  reconcilePendingSweeps,
  reconcileResidualBuys,
  reconcileTreasuryFromCustody,
} from './feeCollector.js';
import { ata2022 } from './rexTransfer.js';
import { unitsOf } from './shares.js';
import { executeWithdrawal, type WithdrawDeps } from './withdrawExec.js';
import { deliverRex } from './rexDeliver.js';
import { fundEquityUsd, sdkPorts, waitHlCredit as hlWaitCredit, mirrorPass, reduceAndSettle, approveAgentOnHl } from './hlLive.js';
import { ensureGasFromUsdc } from './gasAutoFund.js';
import {
  redriveParkedTradeLegs,
  redriveUnstartedTradeLegs,
  redrivePreSwapTradeLegs,
  redriveUnvaluedDeposits,
  usdcDeltaOfTx,
} from './redrive.js';
import { ATA_PROGRAM_ID } from './rexTransfer.js';
import { confirmSig } from './confirm.js';
import { privateKeyToAccount } from 'viem/accounts';
import path from 'node:path';
import { registerFundRoutes, type FundRouteDeps } from './routes.js';
import { issueReferralCode, tryBindReferral, walletsInteractedOnchain } from './referralsLive.js';
import type { FastifyInstance } from 'fastify';

// Dual-RPC split (both keyless). READS (getBalance / getSignatures /
// getParsedTransaction / getSignatureStatuses-confirm) dominate call volume and
// go to a fresh, un-throttled endpoint. publicnode serves reads with fresh state
// and no rate limit but does NOT reliably propagate sends (proven 2026-08-07:
// sendRawTransaction is accepted then dropped). The low-volume SENDS go to an
// endpoint that DOES propagate (official mainnet-beta) — a handful of sends per
// deposit stays under its rate limit, while routing the high-volume reads there
// caused a 429 storm that starved the money path. Override either for a paid RPC.
const MAINNET_RPC = process.env.MAINNET_RPC_URL ?? 'https://solana-rpc.publicnode.com';
const MAINNET_SEND_RPC = process.env.MAINNET_SEND_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
const REX_POOL = process.env.REX_POOL_ADDRESS ?? '8XzxTTCfQ49N5awdmtLAoK7MKmZ65AAaTpqryD9M1jL7';

/** §1.1 — the REX fraction of a deposit (1 = 100% REX, 0.5 = 50/50). Pure so the
 *  strand-safety invariant is unit-testable: the trade half is only ever swept
 *  when the CCTP→HL rail is proven live (`tradeRailLive`); otherwise everything
 *  goes to withdrawable REX. FUND_REX_ONLY hard-forces REX-only regardless. */
export function effectiveSplitFrac(opts: {
  rexOnly: boolean;
  tradeRailLive: boolean;
  split: number;
}): number {
  if (opts.rexOnly) return 1;
  return opts.tradeRailLive ? opts.split : 1;
}

function loadKeypair(path: string): Keypair | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8')) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  } catch {
    return null;
  }
}

function loadSeed(path: string): Buffer | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8')) as { seedHex: string };
    const seed = Buffer.from(raw.seedHex, 'hex');
    return seed.length >= 16 ? seed : null;
  } catch {
    return null;
  }
}

export interface FundOperator {
  registerRoutes(app: FastifyInstance): void;
  /** Start armed loops; returns which subsystems armed (for the log). */
  start(): { watcher: boolean; sampler: boolean; epochs: boolean; note: string[] };
  stop(): void;
}

export function buildFundOperator(): FundOperator {
  const store = new FundStore(FUND_DB_ABS_PATH);
  const ledger = store.loadLedger();
  // Boot crash-recovery for BOTH legs (REX CRIT-2 + trade-leg C2): park any
  // deposit stuck at an in-flight state in ALERT + a `${leg}_recover:` pointer
  // for manual reconciliation. MUST run before loadTracker (memory reads the
  // corrected state). Full idempotent auto-resume is a tracked follow-up.
  store.recoverStuckDeposits();
  // §3.5 — reconcile any fee sweep that sent REX but crashed before debiting
  // treasury (exactly-once); over-counting treasury would else over-serve
  // referrers from the platform cut. No-op when there is nothing to reconcile.
  reconcileFeeDebits(store, ledger);
  const tracker = store.loadTracker();
  const sampler = new TwapSampler(store);
  const queue = new WithdrawQueue();
  for (const w of store.pendingWithdrawals()) queue.enqueue(w.id); // resume
  const conn = new Connection(MAINNET_RPC, 'finalized');
  // Send-only connection (propagation-reliable). Used solely to broadcast signed
  // money-path txs; all reads/confirms stay on `conn`. When both env vars point
  // at the same URL this is just a second handle to one endpoint (harmless).
  const sendConn = new Connection(MAINNET_SEND_RPC, 'confirmed');
  // REX buys on a Pump.fun AMM whose ~1% swap FEE is reported inside Jupiter's
  // priceImpactPct; a 100-bps budget sits BELOW that floor so every tranche
  // impact-aborts and the buy never fills. 300 bps clears the fee + a real-impact
  // margin (real depth impact is ~0.1%). Shared by the REX leg, withdrawal
  // market-buys, and the §7.5 referrer residual buy. Env-tunable.
  const rexSlippageBps = Math.max(100, Number(process.env.FUND_REX_SLIPPAGE_BPS ?? '300') || 300);
  const chainReader = new Web3ChainReader(conn);
  const pyth = new PythOracle();
  const jupiter = new JupiterClient(defaultJsonFetch);
  // AMM pool-reserve reads (getAccountInfo / getMultipleAccounts for the REX
  // pool + vaults) go to the reliable send endpoint, NOT the bulk-read one:
  // publicnode serves simple reads but not these pool account reads (the REX
  // price silently went to 0 when this pointed at publicnode). Low frequency
  // (5-min market refresh + per-tranche reserve check) keeps it well under the
  // send endpoint's rate limit.
  const rpc = httpRpcJson(MAINNET_SEND_RPC);

  const masterSeed = loadSeed(MAINNET_KEY_PATHS.masterSeed);
  const rexVault = loadKeypair(MAINNET_KEY_PATHS.rexVault);
  // sol-ops holds the trade-leg SOL after capture (it swaps to USDC → CCTP).
  const solOps = loadKeypair(MAINNET_KEY_PATHS.solOps);
  // arb-ops (EVM) = the HL master account: receives the CCTP mint on Arbitrum,
  // sends the Bridge2 deposit. Its address IS REX_HL_ACCOUNT (evm.ts header).
  const arbOpsRaw = (() => {
    try {
      return JSON.parse(fs.readFileSync(MAINNET_KEY_PATHS.arbOps, 'utf8')) as { evmPrivateKey?: string };
    } catch {
      return null;
    }
  })();
  const arb =
    arbOpsRaw?.evmPrivateKey && /^0x[0-9a-fA-F]{64}$/.test(arbOpsRaw.evmPrivateKey)
      ? arbClients(arbOpsRaw.evmPrivateKey as `0x${string}`)
      : null;
  // HL live feed: the agent key signs read-only info calls; REX_HL_ACCOUNT is
  // the unified master account (= the arb_ops address that receives Bridge2
  // credits). Both optional — absent ⇒ equity stays 0 (REX-only path still works).
  const hlAgentRaw = (() => {
    try {
      return JSON.parse(fs.readFileSync(MAINNET_KEY_PATHS.hlAgent, 'utf8')) as { evmPrivateKey?: string };
    } catch {
      return null;
    }
  })();
  const hlAccount = process.env.REX_HL_ACCOUNT as `0x${string}` | undefined;
  const hlPorts =
    hlAgentRaw?.evmPrivateKey && /^0x[0-9a-fA-F]{64}$/.test(hlAgentRaw.evmPrivateKey)
      ? sdkPorts(hlAgentRaw.evmPrivateKey as `0x${string}`)
      : null;
  // Agent public address (derived from its key) — the master approves THIS on HL.
  const hlAgentAddress =
    hlAgentRaw?.evmPrivateKey && /^0x[0-9a-fA-F]{64}$/.test(hlAgentRaw.evmPrivateKey)
      ? privateKeyToAccount(hlAgentRaw.evmPrivateKey as `0x${string}`).address
      : undefined;

  // Route-served market cache (refreshed by the sampler loop AND lazily, on
  // demand, from the balances route so a user's reading is never a stale
  // 5-minute-old price nor a cold-start zero — §6.1 demands an exact valuation).
  const cache = { equityUsd: 0, rexUsd: 0, reserveUsd: 0, marketAt: 0 };
  const MARKET_TTL_MS = 15_000;
  let vaults: PoolVaults | null = null;
  const timers: NodeJS.Timeout[] = [];

  async function refreshMarket(): Promise<void> {
    vaults ??= await discoverPoolVaults(rpc, REX_POOL);
    const reserves = await readPoolReserves(rpc, vaults);
    const sol = await pyth.solUsdLatest();
    cache.reserveUsd = reserveUsdSolSide(reserves, sol.priceUsd);
    cache.rexUsd = spotUsdPerRex(reserves, sol.priceUsd, REX_BASE);
    // §3.2 live fund equity from HL (all clearinghouses + spot), when armed.
    if (hlPorts && hlAccount) {
      cache.equityUsd = await fundEquityUsd(hlPorts, hlAccount).catch(() => cache.equityUsd);
    }
    cache.marketAt = Date.now();
    sampler.record('rex_usd', cache.rexUsd, Date.now());
    if (ledger.totalShares > 0) {
      sampler.record('nav', navPerShare(cache.equityUsd, ledger.totalShares), Date.now());
    }
  }

  /** Freshness-gated refresh for the request path: refetch only when the cache
   *  is older than the TTL, and NEVER throw into the route (a transient RPC
   *  hiccup falls back to the last good price rather than 500-ing a balance
   *  read). Bounded to ~1 refetch/TTL even under the 10s frontend poll. */
  async function ensureFreshMarket(): Promise<void> {
    if (Date.now() - cache.marketAt <= MARKET_TTL_MS) return;
    try {
      await refreshMarket();
    } catch {
      /* keep last good cache */
    }
  }

  /** §6.1 display valuation — the 30-min REX TWAP (NEVER raw spot, which is
   *  thin-pool-manipulable), with a cold-start fallback to the last spot until
   *  30min of samples exist. Shared by the balance route + the REX-leg cost
   *  basis + the withdraw waterfall so every surface values REX identically. */
  function rexTwap30Usd(): number {
    try {
      return sampler.twap('rex_usd', 30 * 60_000, Date.now(), 3);
    } catch {
      return cache.rexUsd;
    }
  }

  // A non-zero DEFAULT floor so funding is NEVER hard-blocked at $0 just because
  // the pool-reserve read failed (public RPC throttles it). Comfortably above
  // the small-wallet test; large deposits still park via the reserve cap when a
  // real reserve is known. Overridable, but works with ZERO env config.
  // Kept BELOW the typical reserve-based §5 cap (~$850 at a ~$42k pool) so that
  // when the pool reads, the real 2%-of-reserve cap governs (max() picks it);
  // this floor only applies as an anti-block last resort when the read fails.
  const DEFAULT_DEPOSIT_CAP_USD = Number(process.env.FUND_DEFAULT_CAP_USD ?? '250') || 250;

  // The REX-buy TWAP sizes tranches against the pool reserve. That read (PumpSwap
  // vaults via getTokenAccountsByOwner/getMultipleAccounts) is exactly what a
  // throttling public RPC drops — and planTwap THROWS on reserve<=0, hard-failing
  // the whole buy so a deposit is received but never converted (balance stuck 0).
  // This fallback keeps the buy alive: it only affects SIZING; the real safety is
  // the per-tranche LIVE Jupiter price-impact guard (twapExec rule 3), which is
  // independent of this number. ~$40k ≈ the measured SOL-side reserve.
  const FALLBACK_RESERVE_USD = Number(process.env.FUND_POOL_RESERVE_USD ?? '40000') || 40000;

  /** Refresh best-effort, then return a NON-ZERO reserve so the TWAP can always
   *  size a tranche even when the pool read is failing. */
  async function readReserveUsdResilient(): Promise<number> {
    try {
      await refreshMarket();
    } catch {
      /* RPC hiccup — fall through to the last cache / fallback */
    }
    return cache.reserveUsd > 0 ? cache.reserveUsd : FALLBACK_RESERVE_USD;
  }

  /** The §5 deposit cap — the SAME number the /fund/address route advertises AND
   *  onDeposit enforces (M1). Explicit FUND_DEPOSIT_CAP_USD override wins; else
   *  the reserve-based cap floored by DEFAULT so it is NEVER 0/undefined (which
   *  would show "max deposit $0" and block or park every deposit). */
  function effectiveCapUsd(): number {
    const override = Number(process.env.FUND_DEPOSIT_CAP_USD ?? '0') || 0;
    if (override > 0) return override;
    const reserveCap = cache.reserveUsd > 0 ? depositCapUsd(cache.reserveUsd) : 0;
    return Math.max(reserveCap, DEFAULT_DEPOSIT_CAP_USD);
  }

  /** Shared TWAP buy of `usd` worth of REX via the rex-vault (used by the REX
   *  leg, withdrawal market-buys, and the §7.5 referrer residual buy). */
  async function buyRexUsd(usd: number, windowSec: number, onRemaining?: (remainingUsd: number) => void) {
    if (!rexVault) throw new Error('rex vault key missing');
    const vault = rexVault;
    return executeTwapBuy(
      {
        readReserveUsd: () => readReserveUsdResilient(),
        solUsd: async () => (await pyth.solUsdLatest()).priceUsd,
        quote: (lamportsIn) =>
          jupiter.quote({ inputMint: SOL_MINT, outputMint: REX_MINT_MAINNET, amountRaw: lamportsIn, slippageBps: rexSlippageBps }),
        executeSwap: async (q) => {
          const tx = await jupiter.swapTx(q, vault.publicKey.toBase58());
          return signSendAndAccount(conn, vault, tx.swapTransaction, REX_MINT_MAINNET, sendConn);
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        rand: () => Math.random(),
        onProgress: (ev) => onRemaining?.(ev.remainingUsd),
      },
      usd,
      windowSec,
      rexSlippageBps,
    );
  }

  /** §1.2/§1.3 — the REX leg of one confirmed deposit. Single-attempt by
   *  design: a mid-TWAP failure leaves partially-spent SOL / partially-bought
   *  REX in the vault whose exact amount we do NOT persist per-tranche, so an
   *  automatic re-run could double-spend. On ANY failure after entering
   *  SWAPPING_REX the leg parks in ALERT for ops (matches the twapExec
   *  "parked for ops" contract) rather than retrying blind. */
  async function runRexLeg(row: DepositRow, rexPrincipalLamports: bigint): Promise<void> {
    if (!rexVault) throw new Error('rex vault key missing');
    // Re-entrancy guard: only open the leg from its start state. If a prior
    // attempt already advanced it (crash/restart), do NOT re-issue the illegal
    // PENDING→ state transition — surface for ops instead.
    const cur = tracker.get(row.txSignature);
    if (cur && cur.rexLeg !== 'PENDING_SOL_CONFIRM') {
      throw new Error(`runRexLeg: leg already ${cur.rexLeg} — not re-entrant, ops must resolve`);
    }
    tracker.advanceRex(row.txSignature, 'SWAPPING_REX', Date.now(), null);
    store.updateDeposit(row, row.history.at(-1));
    // Target the SOL actually captured into the rex-vault (A2 fix), minus a
    // small fee reserve so tranche/priority fees come from headroom, never
    // principal. USD is priced at the current SOL mark (the buy runs now).
    const spendLamports = rexPrincipalLamports - REX_LEG_FEE_RESERVE_LAMPORTS;
    if (spendLamports <= 0n) throw new Error('runRexLeg: rex principal below fee reserve');
    const solUsdNow = (await pyth.solUsdLatest()).priceUsd;
    const rexUsd = (Number(spendLamports) / 1e9) * solUsdNow;
    // rexSlippageBps (hoisted): clears the Pump.fun fee floor — see its def.
    const result = await executeTwapBuy(
      {
        readReserveUsd: () => readReserveUsdResilient(),
        solUsd: async () => (await pyth.solUsdLatest()).priceUsd,
        quote: (lamportsIn) =>
          jupiter.quote({
            inputMint: SOL_MINT,
            outputMint: REX_MINT_MAINNET,
            amountRaw: lamportsIn,
            slippageBps: rexSlippageBps,
          }),
        executeSwap: async (q) => {
          const tx = await jupiter.swapTx(q, rexVault.publicKey.toBase58());
          return signSendAndAccount(conn, rexVault, tx.swapTransaction, REX_MINT_MAINNET, sendConn);
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        rand: () => Math.random(), // jitter only — never accounting
      },
      rexUsd,
      300,
      rexSlippageBps,
    );
    // S1/S8 — credit whatever REX ACTUALLY landed, at its REALIZED average
    // price, BEFORE surfacing any park. `executeTwapBuy` returns the REX bought
    // by the tranches that filled even when it parks; throwing before crediting
    // (the old code) discarded that on-chain REX forever. The realized price
    // (spentUsd/units) is the true cost basis and is never 0 when units>0 — a 0
    // hwm_price would tax the whole lot at the next epoch.
    if (result.totalUnits > 0n) {
      const wholeRex = Number(result.totalUnits) / Number(REX_BASE);
      const execPriceUsd =
        result.spentUsd > 0 && wholeRex > 0 ? result.spentUsd / wholeRex : rexTwap30Usd();
      ledger.creditRexUnits(row.userId, result.totalUnits, execPriceUsd > 0 ? execPriceUsd : rexTwap30Usd());
      store.saveLedger(ledger);
    }
    if (result.alert) throw new Error(result.alert);
    tracker.advanceRex(row.txSignature, 'REX_SETTLED', Date.now(), result.tranches.at(-1)?.sig ?? null);
    store.updateDeposit(row, row.history.at(-1));
    // §7.1 — first confirmed funding marks the user ACTIVE and issues their
    // referral code (idempotent, non-fatal). In REX-only mode the trade leg
    // never runs, so this is where funding is confirmed for the REX path.
    store.markFunded(row.userId, Date.now());
    try {
      issueReferralCode(store, row.userId);
    } catch {
      /* code issuance is best-effort; a failure never blocks the deposit */
    }
    // §7.2 — attempt the pending referral binding now that funding is ACTIVE,
    // with the §7.7.2 on-chain-interaction signal. Best-effort: a binding
    // failure or RPC hiccup never blocks the deposit.
    const pendingCode = store.getPendingReferral(row.userId);
    if (pendingCode) {
      try {
        const referrer = store.userByReferralCode(pendingCode);
        const interacted = referrer
          ? await walletsInteractedOnchain(chainReader, row.userId, referrer.user_id)
          : false;
        const res = tryBindReferral(store, row.userId, pendingCode, interacted);
        // Clear once resolved (bound OR a terminal reject); keep only on a
        // transient not_active race (won't happen here — we just marked funded).
        if (res.verdict.ok || res.verdict.reason !== 'not_active') store.clearPendingReferral(row.userId);
      } catch {
        /* binding is best-effort */
      }
    }
  }

  async function onDeposit(row: DepositRow): Promise<void> {
    // §1.2 valuation. USDC is 1:1 (no oracle). SOL is valued at the Pyth price
    // AT CONFIRMATION — and if that historical price can't be had we do NOT
    // silently fall back to spot-now (that subverts the "at confirmation" rule
    // and the staleness guard); the deposit stays PENDING and the next poll
    // retries the valuation.
    let depositUsd: number;
    if (row.mint === USDC_SOL_MINT) {
      depositUsd = Number(row.amountRaw) / 1e6;
    } else {
      let sol;
      try {
        sol = await pyth.solUsdAt(Math.floor(row.blockTimeMs / 1000));
      } catch {
        // The at-confirmation SOL price is momentarily unavailable (Hermes/RPC
        // hiccup, pruned history). The deposit must stay PENDING — but the
        // watcher has ALREADY advanced its cursor past this sig and dedups it on
        // every later poll, so onDeposit is NEVER re-invoked on its own (the old
        // "a later poll re-drives" comment was false). Persist a durable marker so
        // the redrive pass re-drives THIS exact row until it values and captures.
        // 2026-08-13: a transient Pyth fail permanently stranded a real SOL
        // deposit ("aparece en cero"). The marker is cleared by the redrive scan
        // once the row provably advances past PENDING.
        store.setKv(`deposit_unvalued:${row.txSignature}`, String(row.blockTimeMs));
        return;
      }
      depositUsd = (Number(row.amountRaw) / 1e9) * sol.priceUsd;
    }

    // §5 dynamic cap: refuse (park for ops) an over-cap deposit instead of
    // grinding it into an ALERT via planTwap's MAX_TRANCHES backstop. Uses the
    // SAME effective cap the /fund/address route advertises (M1) — the explicit
    // FUND_DEPOSIT_CAP_USD override wins, else the reserve cap. When neither is
    // known (cold-start reserve unknown, no override) we refresh once and, if
    // still unknown, park rather than accept an UNBOUNDED deposit (the old code
    // silently skipped the cap when reserve==0).
    if (depositUsd > effectiveCapUsd()) {
      tracker.advanceRex(row.txSignature, 'ALERT', Date.now(), null);
      store.updateDeposit(row, row.history.at(-1));
      store.setKv(`over_cap:${row.txSignature}`, String(depositUsd));
      return;
    }

    // HIGH-4 — reject a too-small SOL deposit BEFORE capture so its SOL stays on
    // the user's HD address (refundable) instead of being swept then parked in
    // ALERT (stranded in the vault). USDC deposits are handled in the capture
    // block below.
    if (row.mint !== USDC_SOL_MINT && row.amountRaw < MIN_DEPOSIT_LAMPORTS) {
      tracker.advanceRex(row.txSignature, 'ALERT', Date.now(), null);
      store.updateDeposit(row, row.history.at(-1));
      store.setKv(`below_min:${row.txSignature}`, String(row.amountRaw));
      return;
    }

    // §3.3 account lock: the whole per-deposit ledger critical section runs
    // under the ledger mutex so concurrent deposits serialize (and their TWAP
    // buys don't jointly breach the §1.3 0.5%-of-reserve tranche cap).
    await ledger.runExclusive(async () => {
      try {
        // §1.1 CAPTURE — move the deposit off the per-user HD address into the
        // funding wallets BEFORE spending (A2 fix: the REX buy must draw the
        // user's own deposited SOL, not the vault's float). One atomic tx:
        // rex-half → rexVault, trade-half → solOps. On crash-resume the HD is
        // already drained, so a re-driven onDeposit's capture returns null and
        // parks for ops — no double-sweep, no double-buy.
        if (row.mint === USDC_SOL_MINT) {
          // USDC-deposit capture (USDC→REX buy + direct CCTP burn) is not wired
          // yet; the $11 runbook is a SOL deposit. Park rather than mis-route.
          tracker.advanceRex(row.txSignature, 'ALERT', Date.now(), null);
          store.updateDeposit(row, row.history.at(-1));
          store.setKv(`usdc_deposit_unsupported:${row.txSignature}`, String(depositUsd));
          return;
        }
        if (!masterSeed || !rexVault) throw new Error('master seed / rex vault missing');
        if (!solOps) throw new Error('sol-ops key missing — cannot capture deposit');
        const u = store.getUser(row.userId);
        if (!u) throw new Error(`no user row for ${row.userId}`);
        const hd = depositKeypair(masterSeed, u.deposit_index);
        // §1.1 split — 50/50 (REX / Hyperliquid-copy) is the DEFAULT, but ONLY
        // once the trade rail is actually live end-to-end. `tradeRailLive` is the
        // exact same gate the trade leg itself uses below (FUND_CCTP_READY=1 +
        // full CCTP/HL key set): while it's false, route 100% → REX so the trade
        // half is NEVER swept into sol-ops where the user can't withdraw it
        // (stranding their money is worse than a slightly-late 50/50). The moment
        // the rail is armed, every new deposit auto-splits 50/50 with no code
        // change. FUND_REX_ONLY=1 is a hard override that forces REX-only.
        const tradeRailLive = process.env.FUND_CCTP_READY === '1' && tradeArmed();
        const splitFrac = effectiveSplitFrac({
          rexOnly: process.env.FUND_REX_ONLY === '1',
          tradeRailLive,
          split: FUND_SPLIT,
        });
        // HIGH-1 — durable "capturing" intent BEFORE the irreversible sweep send.
        // A crash between here and the leg advancing to SWAPPING_REX leaves this
        // marker at '1'; recoverStuckDeposits() then parks the row in ALERT
        // instead of silently stranding the swept SOL (user shows zero).
        store.setKv(`capturing:${row.txSignature}`, '1');
        // Cap the sweep to THIS deposit's lamports (S2) so a second deposit to
        // the same reused HD address can't be swept under this row.
        const cap = await captureSolDeposit(
          conn,
          hd,
          rexVault.publicKey,
          solOps.publicKey,
          splitFrac,
          row.amountRaw,
          sendConn,
        );
        if (!cap) throw new Error('capture: HD balance below rent+fee (nothing to sweep)');
        // Persist the trade-leg principal so the (gated) CCTP leg + a resume
        // both know exactly how much sol-ops holds for this deposit.
        store.setKv(`trade_lamports:${row.txSignature}`, String(cap.split.tradeLamports));
        await runRexLeg(row, cap.split.rexLamports);
        // leg advanced past PENDING_SOL_CONFIRM (SWAPPING_REX/REX_SETTLED/ALERT)
        // → the capture window is closed; clear the crash marker.
        store.setKv(`capturing:${row.txSignature}`, 'done');
      } catch (e) {
        store.setKv(`capturing:${row.txSignature}`, 'done'); // parked below — no longer in the capture window
        // Single-attempt (see runRexLeg): park for ops, do NOT auto-retry.
        // Only non-terminal legs can move to ALERT (REX_SETTLED is terminal).
        // Persist the exact failure (message only — never secrets) so a parked
        // deposit is diagnosable without a live logger (mirrors trade_error).
        store.setKv(`rex_error:${row.txSignature}`, e instanceof Error ? e.message : String(e));
        const leg = tracker.get(row.txSignature)?.rexLeg;
        if (leg === 'PENDING_SOL_CONFIRM' || leg === 'SWAPPING_REX') {
          tracker.advanceRex(row.txSignature, 'ALERT', Date.now(), null);
          store.updateDeposit(row, row.history.at(-1));
        }
      }
    });
    // Trade leg (solOps → USDC → CCTP → HL → shares). Runs ONLY when the CCTP
    // path is explicitly armed AND the REX leg settled (capture succeeded).
    // The $11 runbook leaves FUND_CCTP_READY unset ⇒ REX-only, no strand risk.
    if (
      process.env.FUND_CCTP_READY === '1' &&
      tradeArmed() &&
      tracker.get(row.txSignature)?.rexLeg === 'REX_SETTLED'
    ) {
      const tl = store.getKv(`trade_lamports:${row.txSignature}`);
      const tradeLamports = tl ? BigInt(tl) : 0n;
      if (tradeLamports > 0n) {
        // §2.5 v2 — Arbitrum gas is now self-funded INSIDE the leg (gasFromUsdc
        // seam, after the swap): the leg holds USDC at that point, so the slice
        // sizes exactly against the DLN quote and needs no SOL float. The whole
        // trade half enters the leg. Runs OUTSIDE the account mutex (attestation
        // is ~15-20 min); the FSM is crash-resumable and share-emission re-locks.
        await runLegLocked(row.txSignature, () =>
          runTradeLeg(tradeDeps(tradeLamports), row, tradeLamports),
        ).catch((e) => {
          store.setKv(`trade_error:${row.txSignature}`, e instanceof Error ? e.message : 'error');
        });
      }
    }
  }

  // §4.1 withdrawal processor — strictly one in flight (WithdrawQueue lock),
  // whole execution under the account mutex. REX-only withdrawals (no trading
  // shares) complete end-to-end here; a withdrawal WITH trading exposure hits
  // the still-pending bridge/reduce deps and parks (documented §4.2 gap).
  // §3.4 copy roster — server-side ONLY (leader addresses never leave the box,
  // per the hard rule). Loaded once from .keys/leaders.json.
  function leaderRoster(): Array<{ address: `0x${string}`; exposureFactor: number }> {
    // TEST knob: with a small fund equity (<$150) most leader positions scale
    // BELOW HL's real $10 minimum order and place nothing — that floor is HL's,
    // not ours, so it can't be lowered. FUND_COPY_EXPOSURE multiplies the
    // per-leader exposureFactor so targets reach ≥$10 and the mechanism can be
    // exercised with test capital. Default 1 (production). Capped to keep the
    // fund from over-levering its tiny equity into an HL margin reject.
    const boost = Math.min(20, Math.max(1, Number(process.env.FUND_COPY_EXPOSURE ?? '1') || 1));
    try {
      const p = path.join(path.dirname(MAINNET_KEY_PATHS.solOps), '..', 'leaders.json');
      const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Array<{ address?: string; exposureFactor?: number }>;
      return raw
        .filter((l): l is { address: string; exposureFactor?: number } => /^0x[0-9a-fA-F]{40}$/.test(l.address ?? ''))
        .map((l) => ({ address: l.address as `0x${string}`, exposureFactor: (l.exposureFactor ?? 1) * boost }));
    } catch {
      return [];
    }
  }

  // §3.4 copy pass: replicate leader TARGET positions into the unified HL
  // account via resting limits. Does NOT touch the share ledger, so it runs
  // WITHOUT the account mutex (a single-flight flag prevents overlap). Emits
  // nothing until the fund actually holds equity (deltas floor at $10).
  // §3.4 one-time agent approval — orders signed by the agent are REJECTED until
  // the master approves it. Runs the first time the fund holds HL equity (master
  // account exists), guarded by a kv marker so it fires exactly once. The master
  // (arb_ops) key is used ONLY here, never on the order path. If it throws, the
  // pass skips (retries in 60s) rather than placing rejectable orders.
  let agentApproved = store.getKv('hl_agent_approved') === '1';
  async function ensureAgentApproved(): Promise<void> {
    if (agentApproved) return;
    if (!arbOpsRaw?.evmPrivateKey || !hlAgentAddress) throw new Error('agent-approval keys missing');
    await approveAgentOnHl(arbOpsRaw.evmPrivateKey as `0x${string}`, hlAgentAddress);
    store.setKv('hl_agent_approved', '1');
    agentApproved = true;
  }

  let mirroring = false;
  async function copyPass(): Promise<void> {
    if (mirroring || !hlPorts || !hlAccount) return;
    if (!(cache.equityUsd > 0)) return; // nothing funded to mirror yet
    const roster = leaderRoster();
    if (roster.length === 0) return;
    mirroring = true;
    try {
      // Gate: never place orders the agent isn't yet allowed to sign.
      await ensureAgentApproved();
      await mirrorPass(hlPorts, hlAccount, roster);
    } catch (e) {
      store.setKv('hl_copy_error', e instanceof Error ? e.message : 'error');
    } finally {
      mirroring = false;
    }
  }

  let draining = false;
  async function drainWithdrawals(): Promise<void> {
    if (draining) return;
    draining = true;
    let deferredAny = false;
    // Withdrawals whose user has a leg in flight are re-enqueued; this set stops
    // the loop once we cycle back to one already deferred this pass (else a queue
    // of all-busy users would spin forever).
    const deferredThisPass = new Set<string>();
    try {
      for (;;) {
        const id = queue.begin();
        if (!id) break;
        if (deferredThisPass.has(id)) {
          // Cycled back to a deferred withdrawal — every remaining one is busy.
          queue.finish(id);
          queue.enqueue(id);
          break;
        }
        const row = store.db
          .prepare('SELECT user_id, state FROM withdrawals WHERE id = ?')
          .get(id) as { user_id: string; state: string } | undefined;
        if (!row) {
          queue.finish(id);
          continue;
        }
        // CRIT-1 crash-safety: executeWithdrawal burns + persists the ledger
        // mid-flight (before the multi-minute bridge and the irreversible REX
        // delivery) and is NOT stage-resumable. Re-running a withdrawal that is
        // past QUEUED would recompute against an already-mutated ledger and can
        // silently deliver partial/nothing. So on re-entry (only reachable after
        // a crash+restart re-enqueue) park it for MANUAL reconciliation instead
        // of re-executing. A fresh withdrawal is always QUEUED here.
        if (row.state !== 'QUEUED') {
          store.setWithdrawalState(id, 'FAILED');
          store.setKv(
            `wd_recover:${id}`,
            `crash-interrupted at state=${row.state}; reconcile ledger vs on-chain before retry`,
          );
          queue.finish(id);
          continue;
        }
        // The withdrawal's buffer clawback (bufferedUsd read + clearBuffer) touches
        // the shared per-user sub-$5 buffer cell OUTSIDE the ledger mutex, exactly
        // as a trade leg does. Serialize on the per-user slot: if a leg holds it,
        // DEFER this withdrawal (re-enqueue) and process the rest, then retry —
        // never run the clawback concurrently with a leg's bufferOrRelease
        // (2026-08-13 Round-4: withdraw-vs-leg buffer double-spend).
        if (!tryAcquireUser(row.user_id)) {
          queue.finish(id);
          queue.enqueue(id);
          deferredThisPass.add(id);
          deferredAny = true;
          continue;
        }
        try {
          await ledger.runExclusive(() =>
            executeWithdrawal(withdrawDeps(row.user_id), id, row.user_id),
          );
        } catch (e) {
          store.setWithdrawalState(id, 'FAILED');
          store.setKv(`wd_error:${id}`, e instanceof Error ? e.message : 'error');
        } finally {
          releaseUser(row.user_id);
          queue.finish(id);
        }
      }
    } finally {
      draining = false;
    }
    // A deferred withdrawal is waiting on a same-user leg (completes in minutes).
    // No periodic drain exists, so self-schedule a retry until the slot frees.
    if (deferredAny) setTimeout(() => void drainWithdrawals().catch(() => undefined), 30_000);
  }

  function withdrawDeps(userWallet: string): WithdrawDeps {
    return {
      ledger,
      store,
      nowMs: () => Date.now(),
      referrerOf: (u) => store.getUser(u)?.referrer_user_id ?? null,
      // §4.1 live trading-side state from HL (all clearinghouses + free spot).
      fundState: async () => {
        if (!hlPorts || !hlAccount) return { equity: cache.equityUsd, freeMarginUsd: 0, positions: [] };
        const [snap, mids] = await Promise.all([hlPorts.fundSnapshot(hlAccount), hlPorts.mids()]);
        return {
          equity: equityTotal(snap.accountValueByDex, snap.spotFreeUsdc),
          freeMarginUsd: snap.spotFreeUsdc,
          positions: snap.positions.map((p) => ({ coin: p.coin, size: p.szi, price: mids[p.coin] ?? 0 })),
        };
      },
      // §4.1 reduce — reduceOnly orders that CROSS the book to fill (a stale
      // snapshot can never flip past zero), then WAIT for the fills to land
      // before returning (audit H3) so the orchestrator's post-close NAV read
      // reflects reality and never bridges more than was actually freed.
      reducePositions: async (reductions) => {
        if (!hlPorts || !hlAccount) throw new Error('hl ports missing');
        await reduceAndSettle(hlPorts, hlAccount, reductions, {
          sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        });
      },
      // §4.2 return path — HL withdraw → CCTP inverse (Arb→Sol) → mint to sol_ops.
      bridgeBackUsd: async (usd) => {
        if (!hlPorts || !hlAccount || !arb || !solOps) throw new Error('§4.2 return path keys missing');
        const feeRecipient = process.env.REX_CCTP_FEE_RECIPIENT;
        if (!feeRecipient) {
          // Refuse rather than guess the fee_recipient account (a wrong one
          // burns funds). Resolve once via `anchor idl fetch` + the on-chain
          // TokenMessenger.fee_recipient, then its USDC ATA.
          throw new Error('§4.2: set REX_CCTP_FEE_RECIPIENT (sol USDC ATA) before return-leg bridging');
        }
        const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
        const now = () => Date.now();
        const units = BigInt(Math.round(usd * 1e6));
        // 1) HL → Arbitrum (arb_ops = master account address)
        await hlPorts.withdrawUsdc(usd, arb.address);
        // 2) wait for the Arbitrum USDC credit before burning it
        for (let i = 0; i < 90; i++) {
          if ((await arb.usdcBalance(arb.address)) >= units) break;
          await sleep(20_000);
        }
        // NEVER burn more than actually credited: if the HL→Arb credit is short
        // after the wait (HL delay / partial fill), fail HERE — clean, diagnosable,
        // funds untouched — instead of sending a doomed burn that reverts only
        // after the shares were already burned. The withdrawal parks FAILED +
        // wd_recover for manual reconcile (2026-08-13 pre-burn assert).
        if ((await arb.usdcBalance(arb.address)) < units) {
          throw new Error('§4.2: Arbitrum USDC credit short of burn amount after wait — parking for reconcile');
        }
        // 3) burn Arbitrum → Solana (recipient = sol_ops USDC ATA)
        const solOpsAta = ataClassic(solOps.publicKey, USDC_MINT_PK);
        const burnHash = await burnUsdcToSolana(arb, units, solOpsAta.toBase58());
        // 4) attestation keyed by the Arbitrum source domain (3)
        const att = await waitForAttestation({ fetchJson: defaultJsonFetch, sleep, nowMs: now }, burnHash, {
          srcDomain: CCTP_DOMAIN_ARBITRUM,
        });
        // 5) receive_message on Solana → mint USDC to sol_ops
        const remoteUsdc = Buffer.concat([Buffer.alloc(12), Buffer.from(USDC_ARB.replace(/^0x/, ''), 'hex')]);
        const ix = receiveMessageIx(att.message, att.attestation, {
          caller: solOps.publicKey,
          recipientAta: solOpsAta,
          feeRecipientAta: new PublicKey(feeRecipient),
          remoteUsdcBytes32: remoteUsdc,
        });
        const tx = new Transaction().add(ix);
        const bh = await sendConn.getLatestBlockhash('confirmed');
        tx.recentBlockhash = bh.blockhash;
        tx.feePayer = solOps.publicKey;
        tx.sign(solOps);
        // sendConn end-to-end + skipPreflight + HTTP-poll confirm — same
        // propagation + preflight + WS-less hazards as the burn (see cctpSolana).
        const sig = await sendConn.sendRawTransaction(tx.serialize(), { maxRetries: 3, skipPreflight: true });
        await confirmSig(sendConn, sig, bh.lastValidBlockHeight, 'receiveMessage');
        // USDC now on sol_ops. The withdraw waterfall's residual buy spends
        // rexVault SOL; replenishing rexVault from this USDC (swap USDC→SOL) is a
        // documented solvency sweep, not required for this withdrawal to deliver.
      },
      rexTwap30Usd: async () => rexTwap30Usd(), // shared 30-min TWAP (H2)
      marketBuyRex: async (usd, onRemaining) => buyRexUsd(usd, 600, onRemaining),
      deliverRexUnits: async (units) => {
        if (!rexVault) throw new Error('rex vault key missing');
        // the withdrawal's user_id IS the wallet address (routes ensureUser by wallet)
        const sig = await deliverRex(conn, rexVault, userWallet, units, undefined, sendConn);
        return { sig };
      },
      // Buffered trade half (sub-$5, waiting for the HL minimum) — clawed back
      // by withdraw-all so it can never strand. Cleared ONLY at the persist
      // points inside executeWithdrawal (memory + disk together).
      bufferedUsd: (userId) => tracker.bufferedUsdc(userId),
      clearBuffer: (userId) => {
        tracker.clearBuffer(userId);
        store.saveBuffer(userId, 0);
      },
      // §4.3 × §7.5-B — never spend referrer-reserved treasury units.
      // Untouchable by the withdraw waterfall: unpaid stream-B referrer cut,
      // stream-A referrer REX parked from an under-filled buy, and units of any
      // in-flight sweep that already left the vault (spending them would deliver
      // this withdrawal with REX that is gone / owed to someone else).
      reservedTreasuryUnits: () =>
        store.unpaidReferralBUnits() + store.parkedReferralAUnits() + store.pendingSweepUnits(),
    };
  }

  /** The trade leg needs the full CCTP+HL key set: sol-ops (burns), arb-ops
   *  (mints + Bridge2 sends), and the HL agent/account (credit polling). */
  function tradeArmed(): boolean {
    return !!(solOps && arb && hlPorts && hlAccount);
  }

  /** §2.2 trade-leg seams wired to the live adapters. Every external action is
   *  crash-resumable via the FSM in bridge.ts; share-emission re-locks. */
  function tradeDeps(_lamports: bigint): TradeLegDeps {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const now = () => Date.now();
    return {
      tracker,
      store,
      sleep,
      nowMs: now,
      swapToUsdc: async (row, lamports) => {
        if (!solOps) throw new Error('sol-ops key missing');
        // R8 idempotency: step() retries this seam on any throw (e.g. a confirm
        // timeout on a LANDED swap). Before re-swapping, verify a prior broadcast
        // on-chain: >0 = already swapped (return it, never double-swap); null =
        // unverifiable (throw → park → the redrive verifies); 0 = failed, re-swap.
        const priorSwap = store.getKv(`swap_sent:${row.txSignature}`);
        if (priorSwap) {
          const d = await usdcDeltaOfTx(conn, priorSwap, solOps.publicKey.toBase58(), USDC_SOL_MINT).catch(
            () => null,
          );
          if (d !== null && d > 0n) return { usdcUnits: d, sig: priorSwap };
          if (d === null) throw new Error('prior swap unverifiable — parking for redrive');
        }
        // Persist the sig at BROADCAST (mirror of burn_sent): a crash before the
        // SWAPPING_USDC advance leaves the row PENDING with zero transitions, and
        // the unstarted redrive VERIFIES this marker on-chain instead of blindly
        // re-swapping the principal (2026-08-13 double-swap gap).
        const { sig, usdcUnits } = await swapSolToUsdc(conn, solOps, jupiter, lamports, undefined, sendConn, (s) =>
          store.setKv(`swap_sent:${row.txSignature}`, s),
        );
        return { usdcUnits, sig };
      },
      // §2.5 v2 — gas slice in USDC, post-swap: confirmed DLN USDC→ETH order to
      // arb_ops sized to unlock the imminent mint+Bridge2 (idempotent; a skip
      // is fail-safe via the burn preflight). Keeps ≥5.5 USDC for the burn.
      gasFromUsdc: async (row, usdcUnits) => {
        if (process.env.FUND_GAS_AUTOFUND !== '1' || !solOps || !arb) return 0n;
        return ensureGasFromUsdc(
          {
            conn: sendConn,
            solOps,
            ethBalance: (owner) => arb.ethBalance(owner),
            arbAddress: arb.address,
            store,
            sleep,
            readyWei: ARB_MIN_GAS_WEI,
            // 'confirmed' — the float swap lands at confirmed; the default
            // finalized read lags it and false-fails the float check.
            solBalanceLamports: async () => BigInt(await conn.getBalance(solOps.publicKey, 'confirmed')),
            swapUsdcToSol: async (units) => (await swapUsdcToSol(conn, solOps, jupiter, units, 100, sendConn)).sig,
            solUsd: async () => (await pyth.solUsdLatest()).priceUsd,
          },
          row.txSignature,
          usdcUnits,
        );
      },
      bufferOrRelease: (userId, usdc) => tracker.bufferOrRelease(userId, usdc),
      burnOnSolana: async (row, usdcUnits) => {
        if (!solOps || !arb) throw new Error('trade keys missing');
        // R8 idempotency: step() retries this seam on any throw (e.g. a confirm
        // timeout on a LANDED burn). Before re-burning the irreversible CCTP
        // burn, verify a prior broadcast on-chain: a negative USDC delta means it
        // already burned (return it, never double-burn); null = unverifiable
        // (throw → park → the parked-at-burn redrive verifies); 0 = failed, re-burn.
        const priorBurn = store.getKv(`burn_sent:${row.txSignature}`);
        if (priorBurn) {
          const d = await usdcDeltaOfTx(conn, priorBurn, solOps.publicKey.toBase58(), USDC_SOL_MINT).catch(
            () => null,
          );
          if (d !== null && d < 0n) return { burnTxSig: priorBurn };
          if (d === null) throw new Error('prior burn unverifiable — parking for redrive');
        }
        // M8 gas preflight: the burn is irreversible, so confirm arb_ops can
        // afford the downstream Arbitrum mint + Bridge2 send BEFORE committing.
        // Insufficient gas throws here (funds NOT yet burned) → step() retries
        // then parks in ALERT, never stranding minted-but-unbridgeable USDC.
        await ensureArbGas(arb);
        const { sig } = await burnUsdcToArbitrum(
          conn,
          solOps,
          usdcUnits,
          arb.address,
          0n,
          sendConn,
          // Persist the sig at BROADCAST — if confirm dies on a landed burn,
          // the redrive recovers from this intent instead of losing the leg.
          (s) => store.setKv(`burn_sent:${row.txSignature}`, s),
        );
        return { burnTxSig: sig };
      },
      attestAndMint: async (burnTxSig) => {
        const att = await waitForAttestation({ fetchJson: defaultJsonFetch, sleep, nowMs: now }, burnTxSig);
        if (!arb) throw new Error('arb-ops missing');
        const mintTxHash = await mintOnArbitrum(arb, att.message, att.attestation);
        return { mintTxHash };
      },
      hlDeposit: async (usdcUnits) => {
        if (!arb) throw new Error('arb-ops missing');
        const txHash = await depositToHlBridge(arb, usdcUnits);
        return { txHash };
      },
      waitHlCredit: async (usdcUnits) => {
        if (!hlPorts || !hlAccount) throw new Error('hl ports missing');
        await hlWaitCredit({ ports: hlPorts, user: hlAccount, sleep, nowMs: now }, Number(usdcUnits) / 1e6, {});
      },
      onCredited: async (row, usdcUnits) => {
        const usdcCredited = Number(usdcUnits) / 1e6;
        await ledger.runExclusive(async () => {
          // Post-credit equity under the lock; NAV uses pre-credit equity
          // (post − credited) so a stale mark can never dilute issuance.
          const postEquity = hlPorts && hlAccount ? await fundEquityUsd(hlPorts, hlAccount) : usdcCredited;
          const equityBefore = Math.max(0, postEquity - usdcCredited);
          ledger.creditDeposit(row.userId, usdcCredited, equityBefore, cache.rexUsd);
          store.saveLedger(ledger);
        });
      },
      onAlert: (row, stepName, err) => {
        store.setKv(`trade_alert:${row.txSignature}`, `${stepName}: ${err instanceof Error ? err.message : 'error'}`);
      },
    };
  }

  // §2.2 recovery — redrive trade legs parked at the burn (swap done, burn
  // never fired). Single-flight; sequential inside (legs share the ops ATA).
  // The 2026-08-11 real-money park is exactly this shape: the gasFromUsdc seam
  // re-arms Arbitrum gas from the leg's own USDC, then the leg resumes at the
  // burn with the swap's exact on-chain output. Guarded to never re-drive past
  // a fired burn (double-bridge impossible).
  let redriving = false;
  // In-process lock: the live trade leg runs OUTSIDE the account mutex, and the
  // unstarted-redrive predicate (rex=SETTLED, trade=PENDING, no trade
  // transitions) is EXACTLY a healthy live deposit in the window between its rex
  // leg settling and its first swap advance. Without this, the 5-min redrive
  // timer firing in that window launches a SECOND runTradeLeg on the same row →
  // the principal is swapped twice (2026-08-12). Every runTradeLeg call — live
  // and redrive — takes this lock; a contended sig is skipped, not double-run.
  const legsRunning = new Set<string>();
  function runLegLocked<T extends 'ACTIVE' | 'ALERT' | 'BUFFERED' | void>(
    sig: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (legsRunning.has(sig)) return Promise.resolve('ALERT' as T);
    legsRunning.add(sig);
    return fn().finally(() => legsRunning.delete(sig));
  }
  // Per-USER in-flight lock. legsRunning guards a SIG; but the sub-$5 buffer is a
  // single per-USER cell mutated (absolute writes, outside the ledger mutex) by
  // ANY buffer-touching path — every trade leg (bufferOrRelease) AND the withdraw
  // clawback (bufferedUsd read + clearBuffer). Two of those for the SAME user,
  // concurrent, corrupt it (strand / double-spend). tryAcquireUser is a SYNC
  // atomic check+set: callers MUST acquire BEFORE their first await and hold
  // across the whole critical section, releasing in a finally. "Skip if
  // contended" (no blocking) — a poll/redrive/withdraw that loses the race
  // retries next tick. 2026-08-13 (Round-3/4) — closes the redrive-vs-live and
  // withdraw-vs-leg buffer races.
  const usersInFlight = new Set<string>();
  const tryAcquireUser = (userId: string): boolean => {
    if (usersInFlight.has(userId)) return false;
    usersInFlight.add(userId);
    return true;
  };
  const releaseUser = (userId: string): void => void usersInFlight.delete(userId);
  async function redrivePass(): Promise<void> {
    if (redriving || !solOps || !arb) return;
    redriving = true;
    try {
      // Pre-swap parks FIRST: a proven-landed failed swap is repaired into the
      // parked-at-burn shape, which the scan right below then resumes.
      await redrivePreSwapTradeLegs({
        store,
        tracker,
        nowMs: () => Date.now(),
        swappedUsdcBySig: (sig) => usdcDeltaOfTx(conn, sig, solOps.publicKey.toBase58(), USDC_SOL_MINT),
        solOpsLamports: async () => BigInt(await conn.getBalance(solOps.publicKey, 'confirmed')),
        tryAcquireUser,
        releaseUser,
        runLegFromStart: (row, lamports) =>
          runLegLocked(row.txSignature, () => runTradeLeg(tradeDeps(lamports), row, lamports)),
      });
      await redriveParkedTradeLegs({
        store,
        tracker,
        nowMs: () => Date.now(),
        swappedUsdc: (c) => usdcDeltaOfTx(conn, c.swapSig, solOps.publicKey.toBase58(), USDC_SOL_MINT),
        // Single-account read (getTokenAccountBalance on the DERIVED classic
        // ATA) — the owner-scan RPC (getProgramAccounts-class) is throttled on
        // public endpoints under operator load and false-empty'd this read.
        usdcAtaBalance: async () => {
          const ata = PublicKey.findProgramAddressSync(
            [
              solOps.publicKey.toBuffer(),
              new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBuffer(),
              new PublicKey(USDC_SOL_MINT).toBuffer(),
            ],
            ATA_PROGRAM_ID,
          )[0];
          const bal = await conn.getTokenAccountBalance(ata);
          return BigInt(bal.value.amount);
        },
        // Negative ATA delta of the intent tx = what the burn actually took;
        // 0n when the tx is FOUND but failed/never-burned (still ours); null
        // when unreadable/not-found — propagate null so the scan blocks instead
        // of re-burning inside the finalization window (2026-08-12 double-burn).
        burnedUsdcOfTx: async (sig) => {
          const d = await usdcDeltaOfTx(conn, sig, solOps.publicKey.toBase58(), USDC_SOL_MINT);
          return d === null ? null : d < 0n ? -d : 0n;
        },
        tryAcquireUser,
        releaseUser,
        runLeg: (row, swappedUsdcUnits, burnTxSig) =>
          runLegLocked(row.txSignature, () =>
            runTradeLeg(tradeDeps(0n), row, 0n, { swappedUsdcUnits, burnTxSig }),
          ),
      });
      // Never-started legs (crash between the rex leg settling and the trade
      // leg's first FSM write — real money 2026-08-11, 3.079 SOL dep 5TEZ…):
      // launch the FULL leg with the captured trade-half. A mid-run failure
      // parks in a shape the scans above already cover.
      await redriveUnstartedTradeLegs({
        store,
        tracker,
        nowMs: () => Date.now(),
        solOpsLamports: async () => BigInt(await conn.getBalance(solOps.publicKey, 'confirmed')),
        swappedUsdcBySig: (sig) => usdcDeltaOfTx(conn, sig, solOps.publicKey.toBase58(), USDC_SOL_MINT),
        isLegRunning: (sig) => legsRunning.has(sig),
        tryAcquireUser,
        releaseUser,
        runLegFromStart: (row, lamports) =>
          runLegLocked(row.txSignature, () => runTradeLeg(tradeDeps(lamports), row, lamports)),
      });
    } catch (e) {
      store.setKv('redrive_error', e instanceof Error ? e.message : 'error');
    } finally {
      redriving = false;
    }
  }
  // Un-valued deposits: a transient at-confirmation SOL-price failure left the
  // row PENDING with a `deposit_unvalued:` marker (the watcher won't re-drive it —
  // cursor advanced + sig deduped). This is a REX-leg/valuation concern that is
  // INDEPENDENT of the CCTP trade rail, so it runs whenever the WATCHER is armed —
  // NOT gated behind redrivePass (which needs arb + FUND_CCTP_READY). Otherwise a
  // REX-only "$11 runbook" deploy would never rescue a Pyth-hiccup strand
  // (2026-08-13 Round-3 finding #2). Single-flight; skips users with a leg in flight.
  let revaluing = false;
  async function revalueUnvaluedPass(): Promise<void> {
    if (revaluing) return;
    revaluing = true;
    try {
      await redriveUnvaluedDeposits({
        store,
        tracker,
        isLegRunning: (sig) => legsRunning.has(sig),
        tryAcquireUser,
        releaseUser,
        redriveDeposit: (row) => onDeposit(row),
      });
    } catch (e) {
      store.setKv('revalue_error', e instanceof Error ? e.message : 'error');
    } finally {
      revaluing = false;
    }
  }

  const routeDeps: FundRouteDeps = {
    store,
    ledger,
    nowMs: () => Date.now(),
    depositAddressFor: (index) => {
      if (!masterSeed) throw new Error('master seed not provisioned');
      return depositAddress(masterSeed, index);
    },
    fundEquityUsd: () => cache.equityUsd,
    rexPriceUsd: () => rexTwap30Usd(), // §6.1 — 30-min TWAP, never manipulable spot (H2)
    poolReserveUsd: () => cache.reserveUsd,
    effectiveDepositCapUsd: () => effectiveCapUsd(), // single source of truth (never 0/null)
    minDepositLamports: MIN_DEPOSIT_LAMPORTS, // same gate onDeposit enforces
    ensureFreshMarket: () => ensureFreshMarket(),
    requestWithdraw: (userId) => {
      const id = `wd_${Date.now().toString(36)}_${userId.slice(0, 6)}`;
      store.enqueueWithdrawal(id, userId, null, Date.now());
      queue.enqueue(id);
      if (MAINNET_ARMED) void drainWithdrawals().catch(() => undefined);
      return id;
    },
    // §6.1 v2 — live copy-strategy feed for the Strategy screen. One HL fetch
    // per 10s regardless of how many clients poll (the fund is ONE account);
    // serves the last good snapshot through transient HL hiccups.
    strategyLive: (() => {
      let memo: { at: number; v: import('./routes.js').StrategyLive | null } = { at: 0, v: null };
      return async () => {
        if (!hlPorts?.strategyState || !hlAccount) return null;
        if (Date.now() - memo.at < 10_000) return memo.v;
        const v = await hlPorts.strategyState(hlAccount).catch(() => null);
        if (v) memo = { at: Date.now(), v };
        else memo.at = Date.now() - 5_000; // failed read: retry in 5s, serve last good
        return v ?? memo.v;
      };
    })(),
  };

  return {
    registerRoutes(app) {
      registerFundRoutes(app, routeDeps);
    },
    start() {
      const note: string[] = [];
      const armedWatcher = MAINNET_ARMED && !!masterSeed && !!rexVault;
      if (!MAINNET_ARMED) note.push('NETWORK/MAINNET_CONFIRM gate closed — no money loops');
      if (!masterSeed) note.push('master seed missing — deposit addresses unavailable');
      if (!rexVault) note.push('rex vault key missing — REX leg disabled');
      if (process.env.FUND_CCTP_READY !== '1') note.push('CCTP adapters pending (M6.9) — trade legs stay PENDING');
      if (process.env.FUND_GAS_AUTOFUND === '1')
        note.push('gas auto-fund ON (in-leg USDC→ETH via deBridge tops arb_ops, SOL float self-restored — no human gas)');

      // Operator wallets whose transfers into a deposit address are internal
      // recoveries/refunds (e.g. a rex-vault sweep-back), never user deposits.
      const ignoreSenders = new Set<string>(
        [rexVault?.publicKey.toBase58(), solOps?.publicKey.toBase58()].filter(
          (a): a is string => !!a,
        ),
      );
      if (armedWatcher) {
        // Per-user in-flight guard: onDeposit AWAITS the full trade leg (swap →
        // burn → ~15-20min attestation → HL credit), so without this a later
        // 30s tick would start a SECOND pollDepositAddress for the SAME user and
        // run onDeposit(D2) CONCURRENTLY with a still-blocked onDeposit(D1). The
        // per-user sub-$5 buffer is a single in-memory cell mutated with absolute
        // writes; two overlapping legs corrupt it (D1's release-zero wipes D2's
        // fresh buffer, or a crash double-spends the co-resident USDC). Serialize
        // intake per user — a user whose prior poll is still running is skipped
        // this tick and picked up on the next free one (2026-08-13). Different
        // users still poll concurrently. Uses the SHARED usersInFlight set so a
        // user with a redrive leg in flight is also skipped (and vice versa).
        timers.push(
          setInterval(() => {
            const users = store.db
              .prepare('SELECT user_id, deposit_address FROM users WHERE deposit_address IS NOT NULL')
              .all() as Array<{ user_id: string; deposit_address: string }>;
            for (const u of users) {
              if (!tryAcquireUser(u.user_id)) continue; // a leg/withdraw for this user is in flight
              void pollDepositAddress(
                { chain: chainReader, store, tracker, onDeposit, ignoreSenders },
                u.user_id,
                u.deposit_address,
              )
                .catch(() => undefined)
                .finally(() => releaseUser(u.user_id));
            }
          }, 30_000),
        );
        // Un-valued deposit rescue — armed with the watcher (NOT the CCTP rail):
        // boot + 5-min scan re-drives Pyth-hiccup strands even in REX-only mode.
        void revalueUnvaluedPass().catch(() => undefined);
        timers.push(setInterval(() => void revalueUnvaluedPass().catch(() => undefined), 5 * 60_000));
      }
      const samplerArmed = MAINNET_ARMED;
      if (samplerArmed) {
        // Warm the market cache immediately so the FIRST balance read after
        // boot carries a real REX price (not the cold-start 0). The 5-min
        // interval keeps the sampler's TWAP fed; the balances route refreshes
        // lazily on top of this for per-read freshness.
        void refreshMarket().catch(() => undefined);
        timers.push(setInterval(() => void refreshMarket().catch(() => undefined), 5 * 60_000));

        // §3.5 — platform BACKLOG sweep. Fees accrued OUTSIDE an epoch
        // crystallization (withdraw-time stream-B cuts) land in treasury with
        // no sweep of their own; this hourly pass sends everything the platform
        // is owed (treasury MINUS the referrer-reserved unpaid stream-B units)
        // to FEE_COLLECTOR — at most once per half-day (idemKey). It first
        // resolves any STUCK `pending:` marker by comparing ledger custody vs
        // the on-chain vault (landed → complete+debit; never sent → re-sweep).
        const MIN_PLATFORM_SWEEP_UNITS = BigInt(process.env.FUND_MIN_PLATFORM_SWEEP_UNITS ?? '100000000'); // 100 REX
        const readVaultRexUnits = async (): Promise<bigint | null> => {
          if (!rexVault) return null;
          try {
            const ataAddr = ata2022(rexVault.publicKey, new PublicKey(REX_MINT_MAINNET));
            const b = await conn.getTokenAccountBalance(ataAddr);
            return BigInt(b.value.amount);
          } catch {
            return null;
          }
        };
        const ledgerTotalRexUnits = (): bigint => {
          let t = ledger.treasuryUnits;
          for (const id of ledger.userIds()) t += unitsOf(ledger.user(id));
          return t;
        };
        const sweepPlatformBacklog = async (): Promise<void> => {
          if (!rexVault) return;
          const stuck = store.db
            .prepare("SELECT COUNT(*) AS n FROM fund_kv WHERE k LIKE 'fee_swept:%' AND v LIKE 'pending%'")
            .get() as { n: number };
          const buyPending = store.db
            .prepare("SELECT 1 FROM fund_kv WHERE k LIKE 'ref_buy_pending:%' AND v != '' LIMIT 1")
            .get();
          const underrun = store.db
            .prepare("SELECT 1 FROM fund_kv WHERE k LIKE 'fee_debit_underrun:%' LIMIT 1")
            .get();
          if (stuck.n > 0 || buyPending || underrun) {
            const onchain = await readVaultRexUnits();
            if (onchain != null) {
              // Absorb an orphaned residual buy FIRST (credits surplus to
              // treasury) so it doesn't mask a sweep's custody shortfall; then
              // reconcile pending sweeps against the recomputed ledger total;
              // finally clamp treasury down to custody if a debit underran.
              reconcileResidualBuys(store, ledger, ledgerTotalRexUnits(), onchain);
              reconcilePendingSweeps(store, ledger, ledgerTotalRexUnits(), onchain);
              reconcileTreasuryFromCustody(store, ledger, ledgerTotalRexUnits() - ledger.treasuryUnits, onchain);
            }
          }
          // Any STILL-open sweep intent means REX already left the vault that
          // treasury has not yet been debited for. Sweeping again — even with a
          // fresh half-day idemKey — double-sends it out of other users' unit
          // backing. Wait until reconcile resolves it (RPC recovered / landed).
          if (store.pendingSweepUnits() > 0n) return;
          // Reserve BOTH the charged-but-unpaid stream-B cut AND stream-A REX
          // parked in treasury from an under-filled residual buy — sweeping
          // either pays the platform with referrer money.
          const reserved = store.unpaidReferralBUnits() + store.parkedReferralAUnits();
          const sweepable = ledger.treasuryUnits > reserved ? ledger.treasuryUnits - reserved : 0n;
          if (sweepable < MIN_PLATFORM_SWEEP_UNITS) return;
          const idemKey = `backlog:${halfDayEpochId(Date.now())}`;
          const sig = await sweepPlatformRex({ conn, sendConn, store, rexVault }, sweepable, idemKey);
          if (sig) debitTreasuryForSweep(store, ledger, sweepable, idemKey);
        };
        // §7.2 — re-attempt pending referral bindings (a `not_active` at
        // funding time previously only retried on the invitee's NEXT deposit;
        // this hourly pass makes the retry autonomous).
        const retryPendingReferralBinds = async (): Promise<void> => {
          const rows = store.db
            .prepare("SELECT k, v FROM fund_kv WHERE k LIKE 'pending_ref:%'")
            .all() as Array<{ k: string; v: string }>;
          for (const r of rows) {
            const userId = r.k.slice('pending_ref:'.length);
            const u = store.getUser(userId);
            if (!u || u.referrer_user_id || !u.funded_at_ms) continue;
            try {
              const referrer = store.userByReferralCode(r.v);
              if (!referrer) continue; // referrer still not active — keep waiting
              const interacted = await walletsInteractedOnchain(chainReader, userId, referrer.user_id);
              const res = tryBindReferral(store, userId, r.v, interacted);
              if (res.verdict.ok || res.verdict.reason !== 'not_active') store.clearPendingReferral(userId);
            } catch {
              /* best-effort — retried next hour */
            }
          }
        };

        // §3.5/§7.6 — crystallize the performance fee for the CURRENT half-day
        // and sweep the platform REX cut to FEE_COLLECTOR. Attempt it EVERY hour
        // AND at boot: `epochCompleted(halfDayEpochId(now))` makes a repeat a
        // no-op, and a first attempt that aborts (e.g. TWAP samples still warming
        // up right after 00:xx) is retried the next hour instead of silently
        // skipping the whole half-day (the old `h===0||h===12` gate lost the
        // epoch entirely if the process was down for that one hour). Runs under
        // the account lock so it cannot interleave with a deposit's ledger mutation.
        const epochAndSweepTick = async (): Promise<void> => {
          // A residual referrer buy that crashed pre-commit (dangling
          // `ref_buy_pending`) must be absorbed into treasury BEFORE this epoch's
          // stream-A payout — the payout serves treasury inventory first, so if
          // the orphaned REX isn't credited yet it market-buys the SAME referrer
          // REX a second time. Same-half-day restarts are guarded by
          // epochCompleted(), but a boot across the half-day boundary uses a fresh
          // epochId that bypasses it; reconciling here closes that window
          // (2026-08-13). Cheap-guarded on the marker so the common path is free.
          const buyPending = store.db
            .prepare("SELECT 1 FROM fund_kv WHERE k LIKE 'ref_buy_pending:%' AND v != '' LIMIT 1")
            .get();
          if (buyPending) {
            const onchain = await readVaultRexUnits();
            if (onchain != null) reconcileResidualBuys(store, ledger, ledgerTotalRexUnits(), onchain);
          }
          await runWeeklyEpoch({
            ledger,
            store,
            sampler,
            nowMs: () => Date.now(),
            epochIdFor: (ms) => halfDayEpochId(ms),
            referrerOf: (u) => store.getUser(u)?.referrer_user_id ?? null,
            // §7.5 residual buy: one TWAP for the residual referrer USD
            // (treasury inventory is served first, in epochJob).
            batchBuyRexForReferrers: async (usd: number) => (await buyRexUsd(usd, 600)).totalUnits,
            // §3.5 — send the platform's 30% REX cut to the collector NOW, then
            // debit treasury so the referrer waterfall never draws on platform
            // inventory. Idempotent per epoch; a send failure leaves the units in
            // treasury for a later sweep (never a loss).
            sweepPlatform: async (platformUnits, epochId) => {
              if (!rexVault) return;
              const sig = await sweepPlatformRex({ conn, sendConn, store, rexVault }, platformUnits, epochId);
              if (sig) debitTreasuryForSweep(store, ledger, platformUnits, epochId);
            },
          }).catch(() => undefined);
          // Always: the backlog sweep — covers withdraw-time platform fees + any
          // epoch sweep that previously failed.
          await sweepPlatformBacklog().catch(() => undefined);
        };
        timers.push(
          setInterval(() => {
            void ledger.runExclusive(() => epochAndSweepTick()).catch(() => undefined);
            void retryPendingReferralBinds().catch(() => undefined);
          }, 60 * 60_000),
        );
        // Boot: run the epoch (retry a half-day missed while down) + backlog
        // sweep NOW, don't wait up to an hour for the first tick.
        void ledger.runExclusive(() => epochAndSweepTick()).catch(() => undefined);
      }
      // §3.4 copy loop — only when the CCTP trade leg is armed (HL gets funded)
      // AND explicitly enabled. Off in the $11 REX-only runbook.
      if (MAINNET_ARMED && tradeArmed() && process.env.FUND_CCTP_READY === '1') {
        timers.push(setInterval(() => void copyPass().catch(() => undefined), 60_000));
        note.push('copy-loop armed (60s mirror pass)');
        // §2.2 recovery — redrive parked-at-burn trade legs: once at boot
        // (recover yesterday's parks immediately), then every 5 min.
        void redrivePass().catch(() => undefined);
        timers.push(setInterval(() => void redrivePass().catch(() => undefined), 5 * 60_000));
        note.push('trade-leg redrive armed (boot + 5m scan)');
      } else {
        note.push('copy-loop off (needs FUND_CCTP_READY=1 + HL/arb keys + funded equity)');
      }

      if (MAINNET_ARMED && rexVault) {
        // Resume any withdrawals left QUEUED by a prior process.
        void drainWithdrawals().catch(() => undefined);
      } else if (!rexVault) {
        note.push('rex vault key missing — withdrawals cannot deliver');
      }
      return { watcher: armedWatcher, sampler: samplerArmed, epochs: samplerArmed, note };
    },
    stop() {
      for (const t of timers) clearInterval(t);
      store.close();
    },
  };
}

/** Non-secret sanity surface for /health-style checks. */
export function fundArmingSummary(): { armed: boolean; network: string } {
  return { armed: MAINNET_ARMED, network: ENV.NETWORK };
}

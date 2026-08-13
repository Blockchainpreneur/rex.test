// PRD-MAINNET §3.2/§3.4 — Hyperliquid LIVE adapters + the mirror pass.
// Pure planning (tested) is separated from the SDK adapter (thin, verified
// against @nktkas/hyperliquid's typed API):
//   - equity snapshot MUST query every dex in HL_DEXES ('' + 9 builder DEXes)
//     — omitting one silently hides positions (spec's explicit trap);
//   - replicate TARGET POSITIONS, never fills; deltas under $10 emit nothing;
//   - orders are RESTING LIMIT (passive offset from mid), never market;
//   - execution signs with the AGENT wallet — the HL master key never
//     touches this process (config.ts hlAgent).
import * as hl from '@nktkas/hyperliquid';
import { privateKeyToAccount } from 'viem/accounts';
import { HL_DEXES } from './types.js';
import { equityTotal } from './shares.js';
import { leaderEquity, mirrorDelta, targetPositionSize, type MirrorOrder } from './mirror.js';
import type { StrategyLive } from './routes.js';

export interface LeaderSnapshot {
  /** accountValue per dex — every HL_DEXES key present. */
  accountValueByDex: Record<string, number>;
  /** Signed positions on the MAIN dex (coin units). */
  positions: Array<{ coin: string; szi: number }>;
  exposureFactor: number;
}

export interface FundSnapshot {
  accountValueByDex: Record<string, number>;
  spotFreeUsdc: number;
  positions: Array<{ coin: string; szi: number }>;
}

/** §3.4 pure pass: sum per-coin targets across ALL leaders (unified account
 *  holds ONE book), diff against the fund's actual positions, floor at $10. */
export function planMirrorOrders(
  fund: FundSnapshot,
  leaders: LeaderSnapshot[],
  mids: Record<string, number>,
): MirrorOrder[] {
  const fundEquity = equityTotal(fund.accountValueByDex, fund.spotFreeUsdc);
  const targetByCoin = new Map<string, number>();
  for (const leader of leaders) {
    const eq = leaderEquity(leader.accountValueByDex);
    if (!(eq > 0)) continue; // dead leader account — nothing to scale from
    for (const p of leader.positions) {
      const t = targetPositionSize(p.szi, eq, fundEquity, leader.exposureFactor);
      targetByCoin.set(p.coin, (targetByCoin.get(p.coin) ?? 0) + t);
    }
  }
  // Coins the fund holds but no leader targets any more → target 0 (close).
  for (const p of fund.positions) {
    if (!targetByCoin.has(p.coin)) targetByCoin.set(p.coin, 0);
  }
  const held = new Map(fund.positions.map((p) => [p.coin, p.szi]));
  const orders: MirrorOrder[] = [];
  for (const [coin, target] of targetByCoin) {
    const mid = mids[coin];
    if (!(mid !== undefined && mid > 0)) continue; // no mark → no order this pass
    const o = mirrorDelta(coin, target, held.get(coin) ?? 0, mid);
    if (o) orders.push(o);
  }
  return orders;
}

/** Resting limit price: passive offset from mid so the order RESTS (buys
 *  below, sells above), rounded to HL's 5-significant-figure px rule. */
export function restingLimitPx(mid: number, isBuy: boolean, passiveBps = 1): number {
  const raw = mid * (1 + (isBuy ? -1 : 1) * passiveBps / 10_000);
  return Number(raw.toPrecision(5));
}

// ---- SDK adapters ----------------------------------------------------------

export interface HlPorts {
  fundSnapshot(user: `0x${string}`): Promise<FundSnapshot>;
  leaderSnapshot(user: `0x${string}`, exposureFactor: number): Promise<LeaderSnapshot>;
  mids(): Promise<Record<string, number>>;
  /** Resting limit order for a signed delta; reduceOnly when shrinking. */
  placeOrder(o: MirrorOrder, px: number, reduceOnly: boolean): Promise<void>;
  /** §4.2 return path — withdraw USDC from HL to the master account's Arbitrum
   *  address (arb_ops). Uncertified live until the M6 mainnet smoke. */
  withdrawUsdc(amountUsd: number, destination: `0x${string}`): Promise<void>;
  /** The fund's resting orders on the main book (all placed by this process). */
  openOrders(user: `0x${string}`): Promise<Array<{ coin: string; oid: number }>>;
  cancelOrders(cancels: Array<{ coin: string; oid: number }>): Promise<void>;
  /** §6.1 v2 — the fund's OWN aggregate positions + recent fills for the
   *  Strategy screen (real-time, no leader data). Optional: only the live SDK
   *  adapter implements it; test fakes and the mirror path never need it. */
  strategyState?(user: `0x${string}`): Promise<StrategyLive>;
}

interface ChState {
  marginSummary: { accountValue: string };
  assetPositions: Array<{ position: { coin: string; szi: string } }>;
}

/**
 * §4.1 reduce-and-SETTLE (audit H3). Places the reduceOnly closes, then POLLS
 * the live book until each targeted position has actually shrunk by the
 * requested size (within `tol`) before returning. The withdraw orchestrator
 * reads post-close NAV immediately after this resolves and bridges that USD —
 * returning before fills land (the old behavior) let it bridge more than was
 * actually freed (solvency under-run on every trading withdrawal). On timeout
 * it THROWS so the withdrawal parks for reconciliation instead of over-bridging.
 * Extracted (vs inline in the operator) so the fill-wait is unit-testable.
 */
export async function reduceAndSettle(
  ports: HlPorts,
  account: `0x${string}`,
  reductions: Array<{ coin: string; reduceSize: number }>,
  opts: { sleep: (ms: number) => Promise<void>; pollMs?: number; maxPolls?: number; tol?: number },
): Promise<void> {
  const { sleep, pollMs = 4_000, maxPolls = 45, tol = 0.02 } = opts;
  const mids = await ports.mids();
  const targets = reductions.filter((r) => r.reduceSize !== 0 && (mids[r.coin] ?? 0) > 0);
  if (targets.length === 0) return;

  const before = await ports.fundSnapshot(account);
  const beforeSize = new Map(before.positions.map((p) => [p.coin, Math.abs(p.szi)]));
  // Expected reduction is capped at the actual position: reduceOnly can't close
  // past zero, so requesting more than held would otherwise never "settle".
  const expected = new Map(
    targets.map((r) => [r.coin, Math.min(Math.abs(r.reduceSize), beforeSize.get(r.coin) ?? 0)]),
  );

  for (const r of targets) {
    const mid = mids[r.coin]!;
    const deltaSize = -r.reduceSize; // close: opposite of the position sign
    const px = Number((mid * (deltaSize > 0 ? 1.002 : 0.998)).toPrecision(5)); // aggressive to fill
    await ports.placeOrder({ coin: r.coin, deltaSize }, px, true);
  }

  for (let i = 0; i < maxPolls; i++) {
    const snap = await ports.fundSnapshot(account);
    const cur = new Map(snap.positions.map((p) => [p.coin, Math.abs(p.szi)]));
    const allSettled = targets.every((r) => {
      const reducedBy = (beforeSize.get(r.coin) ?? 0) - (cur.get(r.coin) ?? 0);
      return reducedBy >= (expected.get(r.coin) ?? 0) * (1 - tol);
    });
    if (allSettled) return;
    await sleep(pollMs);
  }
  throw new Error('§4.1 reduceOnly did not fill within timeout — parking withdrawal for reconciliation');
}

/** HL wire rules: size must be rounded to the asset's szDecimals (a raw float
 *  string 422s the whole order), FLOORED so a mirror never over-sizes. */
export function szToWire(size: number, szDecimals: number): string {
  const f = 10 ** szDecimals;
  return (Math.floor(Math.abs(size) * f) / f).toFixed(szDecimals);
}

/** HL perp price rule: ≤5 significant figures AND ≤(6 − szDecimals) decimals. */
export function pxToWire(px: number, szDecimals: number): string {
  const sig = Number(px.toPrecision(5));
  const maxDec = Math.max(0, 6 - szDecimals);
  const f = 10 ** maxDec;
  const v = Math.round(sig * f) / f;
  // trim trailing zeros without scientific notation
  return String(v);
}

export function sdkPorts(agentPrivateKey: `0x${string}`): HlPorts {
  // FUND_HL_API_URL points info/exchange at a private/rate-limit-friendly host
  // (audit M9); FUND_HL_TESTNET=1 targets Hyperliquid testnet — the safe place
  // to exercise the HL leg before mainnet dollars (runbook Stage 3 prep).
  const transport = new hl.HttpTransport({
    apiUrl: process.env.FUND_HL_API_URL || undefined,
    isTestnet: process.env.FUND_HL_TESTNET === '1',
  });
  const info = new hl.InfoClient({ transport });
  const exchange = new hl.ExchangeClient({
    transport,
    wallet: privateKeyToAccount(agentPrivateKey),
  });
  let assetIndexByCoin: Map<string, { index: number; szDecimals: number }> | null = null;
  async function assetOf(coin: string): Promise<{ index: number; szDecimals: number }> {
    if (!assetIndexByCoin) {
      const meta = (await info.meta()) as unknown as { universe: Array<{ name: string; szDecimals: number }> };
      assetIndexByCoin = new Map(meta.universe.map((u, i) => [u.name, { index: i, szDecimals: u.szDecimals }]));
    }
    const m = assetIndexByCoin.get(coin);
    if (m === undefined) throw new Error(`hl: unknown coin ${coin}`);
    return m;
  }

  async function chAllDexes(user: `0x${string}`): Promise<{ byDex: Record<string, number>; main: ChState }> {
    const byDex: Record<string, number> = {};
    let main: ChState | null = null;
    for (const dex of HL_DEXES) {
      // Only the main ('') clearinghouse is mandatory. A builder-DEX that
      // returns a bad/empty shape (or a transient hiccup) must contribute 0 for
      // that dex — NOT throw and zero out EVERY user's equity (M2). A finite
      // value is used as-is; anything else counts as 0 for that dex.
      let st: ChState | null = null;
      try {
        st = (await info.clearinghouseState(dex === '' ? { user } : { user, dex })) as unknown as ChState;
      } catch (e) {
        if (dex === '') throw e; // the main book is load-bearing — surface it
      }
      const v = st ? Number(st.marginSummary?.accountValue) : NaN;
      byDex[dex] = Number.isFinite(v) ? v : 0;
      if (dex === '') {
        if (!st) throw new Error('hl: main clearinghouse state unavailable');
        main = st;
      }
    }
    return { byDex, main: main! };
  }

  const positionsOf = (st: ChState) =>
    st.assetPositions
      .map((a) => ({ coin: a.position.coin, szi: Number(a.position.szi) }))
      .filter((p) => p.szi !== 0);

  return {
    async fundSnapshot(user) {
      const { byDex, main } = await chAllDexes(user);
      const spot = (await info.spotClearinghouseState({ user })) as unknown as {
        balances: Array<{ coin: string; total: string }>;
      };
      const usdc = spot.balances.find((b) => b.coin === 'USDC');
      return {
        accountValueByDex: byDex,
        spotFreeUsdc: usdc ? Number(usdc.total) : 0,
        positions: positionsOf(main),
      };
    },

    async leaderSnapshot(user, exposureFactor) {
      const { byDex, main } = await chAllDexes(user);
      return { accountValueByDex: byDex, positions: positionsOf(main), exposureFactor };
    },

    async mids() {
      const all = (await info.allMids()) as unknown as Record<string, string>;
      return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, Number(v)]));
    },

    async withdrawUsdc(amountUsd, destination) {
      // HL withdraw3: debits the perp account, credits `destination` on
      // Arbitrum (native USDC). Signed by the agent wallet. Called through the
      // SDK's TYPED surface (audit H4) — the method name/shape is now
      // compiler-verified against @nktkas/hyperliquid, not an `as unknown as`
      // cast that would silently rot if the SDK renamed or reshaped it.
      await exchange.withdraw3({ destination, amount: String(amountUsd) });
    },

    async placeOrder(o, px, reduceOnly) {
      const m = await assetOf(o.coin);
      // Wire-rounding is mandatory: a full-precision float string 422s the
      // whole request ("Failed to deserialize the JSON body", live 2026-08-11).
      const s = szToWire(o.deltaSize, m.szDecimals);
      if (Number(s) === 0) return; // floored to zero — nothing placeable
      await exchange.order({
        orders: [
          {
            a: m.index,
            b: o.deltaSize > 0,
            p: pxToWire(px, m.szDecimals),
            s,
            r: reduceOnly,
            t: { limit: { tif: 'Gtc' } },
          },
        ],
        grouping: 'na',
      });
    },

    async openOrders(user) {
      const oo = (await info.openOrders({ user })) as unknown as Array<{ coin: string; oid: number }>;
      return oo.map((o) => ({ coin: o.coin, oid: o.oid }));
    },

    async cancelOrders(cancels) {
      if (cancels.length === 0) return;
      const withIdx = await Promise.all(
        cancels.map(async (c) => ({ a: (await assetOf(c.coin)).index, o: c.oid })),
      );
      await exchange.cancel({ cancels: withIdx });
    },

    async strategyState(user) {
      // The Strategy screen's real-time feed — the fund's own book only.
      const [st, midsAll, fillsRaw] = await Promise.all([
        info.clearinghouseState({ user }) as unknown as Promise<{
          marginSummary: { accountValue: string };
          assetPositions: Array<{
            position: { coin: string; szi: string; entryPx?: string; unrealizedPnl?: string };
          }>;
        }>,
        info.allMids() as unknown as Promise<Record<string, string>>,
        info.userFills({ user }) as unknown as Promise<
          Array<{ coin: string; side: string; sz: string; px: string; time: number }>
        >,
      ]);
      const positions = st.assetPositions
        .map((a) => a.position)
        .filter((p) => Number(p.szi) !== 0)
        .map((p) => ({
          coin: p.coin,
          side: (Number(p.szi) < 0 ? 'short' : 'long') as 'short' | 'long',
          size: Math.abs(Number(p.szi)),
          entryPx: Number(p.entryPx ?? 0),
          markPx: Number(midsAll[p.coin] ?? 0),
          unrealizedUsd: Number(p.unrealizedPnl ?? 0),
        }));
      // userFills is newest-first; 25 covers the screen without paging.
      const fills = fillsRaw.slice(0, 25).map((f) => ({
        coin: f.coin,
        side: (f.side === 'B' ? 'buy' : 'sell') as 'buy' | 'sell',
        size: Number(f.sz),
        px: Number(f.px),
        timeMs: f.time,
      }));
      return { equityUsd: Number(st.marginSummary.accountValue), positions, fills };
    },
  };
}

/** §3.4 — approve the trade-only AGENT wallet on the master account. Signed by
 *  the MASTER (arb_ops) key via a User-Signed EIP-712 action (gasless on HL).
 *  Orders signed by the agent are REJECTED until this lands, so it must run once
 *  after the master account first exists (post the first Bridge2 credit). The
 *  master key touches HL ONLY here — never the order path. Idempotent on HL
 *  (re-approving the same agent is a no-op / harmless). */
export async function approveAgentOnHl(
  masterPrivateKey: `0x${string}`,
  agentAddress: `0x${string}`,
  agentName = 'rex-copy',
): Promise<void> {
  const transport = new hl.HttpTransport({
    apiUrl: process.env.FUND_HL_API_URL || undefined,
    isTestnet: process.env.FUND_HL_TESTNET === '1',
  });
  const exchange = new hl.ExchangeClient({ transport, wallet: privateKeyToAccount(masterPrivateKey) });
  await exchange.approveAgent({ agentAddress, agentName });
}

/** §3.2 fund equity in USD — Σ all clearinghouses + free spot USDC. */
export async function fundEquityUsd(ports: HlPorts, user: `0x${string}`): Promise<number> {
  const snap = await ports.fundSnapshot(user);
  return equityTotal(snap.accountValueByDex, snap.spotFreeUsdc);
}

/** §2.2 — confirm an HL deposit by POLLING clearinghouseState until equity
 *  rises by (approximately) the expected USD, never by trusting the send
 *  receipt. Resolves with the observed post-credit equity; throws on timeout
 *  so the trade leg parks for ops rather than crediting phantom shares. */
export interface CreditPollDeps {
  ports: HlPorts;
  user: `0x${string}`;
  sleep(ms: number): Promise<void>;
  nowMs(): number;
}
export async function waitHlCredit(
  deps: CreditPollDeps,
  expectedUsd: number,
  opts: { baselineUsd?: number; tolFrac?: number; timeoutMs?: number; pollMs?: number } = {},
): Promise<number> {
  const tol = opts.tolFrac ?? 0.02; // 2% slack for HL fees/rounding
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const pollMs = opts.pollMs ?? 10_000;
  const baseline = opts.baselineUsd ?? (await fundEquityUsd(deps.ports, deps.user));
  const start = deps.nowMs();
  for (;;) {
    const eq = await fundEquityUsd(deps.ports, deps.user);
    if (eq - baseline >= expectedUsd * (1 - tol)) return eq;
    if (deps.nowMs() - start > timeoutMs) {
      throw new Error(`waitHlCredit: no +${expectedUsd} credit within timeout (equity ${eq}, base ${baseline})`);
    }
    await deps.sleep(pollMs);
  }
}

/** One live mirror pass: CANCEL-AND-REPLACE — first cancel every resting fund
 *  order (all ours; live 2026-08-11 three identical asks stacked because an
 *  unfilled resting order leaves positions unchanged, so each pass re-planned
 *  and re-placed the same delta), THEN snapshot, plan and place fresh. This
 *  also re-quotes stale prices when mid drifts away. Reduce-side deltas are
 *  marked reduceOnly so a stale snapshot can never flip a position past zero
 *  unintentionally. */
export async function mirrorPass(
  ports: HlPorts,
  fundUser: `0x${string}`,
  leaders: Array<{ address: `0x${string}`; exposureFactor: number }>,
): Promise<MirrorOrder[]> {
  const resting = await ports.openOrders(fundUser);
  if (resting.length > 0) {
    // A cancel can race a fill ("already canceled or filled") — benign: the
    // snapshots taken AFTER this reflect whatever actually happened.
    await ports.cancelOrders(resting).catch(() => undefined);
  }
  const [fund, mids, ...snaps] = await Promise.all([
    ports.fundSnapshot(fundUser),
    ports.mids(),
    ...leaders.map((l) => ports.leaderSnapshot(l.address, l.exposureFactor)),
  ]);
  const orders = planMirrorOrders(fund, snaps, mids);
  const held = new Map(fund.positions.map((p) => [p.coin, p.szi]));
  const placed: MirrorOrder[] = [];
  for (const o of orders) {
    const cur = held.get(o.coin) ?? 0;
    const opposing = cur !== 0 && Math.sign(o.deltaSize) !== Math.sign(cur);
    // A delta that crosses zero is split: this pass closes (reduceOnly, so a
    // stale snapshot can never overshoot); the flip remainder re-emerges from
    // the target computation next pass. Never one order that does both.
    const size = opposing ? Math.sign(o.deltaSize) * Math.min(Math.abs(o.deltaSize), Math.abs(cur)) : o.deltaSize;
    if (size === 0) continue;
    const capped: MirrorOrder = { coin: o.coin, deltaSize: size };
    const px = restingLimitPx(mids[o.coin]!, size > 0);
    await ports.placeOrder(capped, px, opposing);
    placed.push(capped);
  }
  return placed;
}

// GET /leaders — live leader-strategy metrics tracked from Hyperliquid.
// The leader wallet addresses live in .keys/leaders.json (gitignored) and are
// SERVER-SIDE ONLY: a redaction guard hard-fails the response if any address
// ever appears in the serialized payload (same spirit as S9).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export interface LeaderCfg {
  id: number;
  name: string;
  icon: string;
  desc: string;
  address: string;
}

const HL = 'https://api.hyperliquid.xyz/info';
const CACHE_MS = 120_000;
const DAY_MS = 86_400_000;
// a "best win" must have a real cost basis behind it — filters dust fills
// whose tiny denominators would otherwise headline absurd percentages
const MIN_WIN_BASIS_USD = 100;

const WindowNums = z.object({ d1: z.number(), d7: z.number(), d30: z.number(), all: z.number() }).strict();

const LeaderPublicSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    icon: z.string(),
    desc: z.string(),
    active: z.boolean(),
    pnl: WindowNums,
    pnlPct: WindowNums,
    series: z
      .object({
        d1: z.array(z.number()),
        d7: z.array(z.number()),
        d30: z.array(z.number()),
        all: z.array(z.number()),
      })
      .strict(),
    bestWins: z
      .array(
        z.object({ coin: z.string(), side: z.string(), pnlUsd: z.number(), pnlPct: z.number(), ts: z.number() }).strict(),
      )
      .max(3),
  })
  .strict();
export const LeadersResponseSchema = z.array(LeaderPublicSchema);
type LeaderOut = z.infer<typeof LeadersResponseSchema.element>;

export function loadLeadersConfig(): LeaderCfg[] {
  const path =
    process.env.LEADERS_PATH ?? resolve(process.cwd(), '../../.keys/leaders.json');
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as LeaderCfg[];
    return raw.filter(
      (l) =>
        typeof l.address === 'string' &&
        l.address.startsWith('0x') &&
        typeof l.id === 'number',
    );
  } catch {
    return []; // no config — route serves an empty list
  }
}

export async function hlInfo(body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(HL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
  return res.json();
}

type PortfolioBucket = [
  string,
  { pnlHistory?: [number, string][]; accountValueHistory?: [number, string][] },
];

function nums(hist: [number, string][] | undefined): number[] {
  return (hist ?? []).map(([, v]) => Number(v)).filter((n) => Number.isFinite(n));
}

function windowSeries(buckets: PortfolioBucket[], key: string): number[] {
  return nums(buckets.find((x) => x[0] === key)?.[1]?.pnlHistory);
}

function windowPnl(series: number[]): number {
  if (series.length === 0) return 0;
  return (series[series.length - 1] ?? 0) - (series[0] ?? 0);
}

/** window return % = window PnL over equity at window start. The all-time
 *  window uses median equity instead — start equity there is the account's
 *  first tiny deposit, which would inflate the figure into the thousands. */
function windowPct(buckets: PortfolioBucket[], key: string, pnl: number): number {
  const equity = nums(buckets.find((x) => x[0] === key)?.[1]?.accountValueHistory).filter(
    (v) => v > 0,
  );
  if (equity.length === 0) return 0;
  const base =
    (key === 'allTime'
      ? [...equity].sort((a, b) => a - b)[Math.floor(equity.length / 2)]
      : equity[0]) ?? 0;
  if (base <= 0) return 0;
  return (pnl / base) * 100;
}

/** latest known account equity across buckets (0 if unknown) */
function latestEquity(buckets: PortfolioBucket[]): number {
  const eq = nums(buckets.find((x) => x[0] === 'allTime')?.[1]?.accountValueHistory);
  return eq.length ? (eq[eq.length - 1] ?? 0) : 0;
}

interface Fill {
  time: number;
  coin: string;
  closedPnl: string;
  px?: string;
  sz?: string;
  dir?: string;
}

/** exported for tests: builds the public shape — never includes the address */
export function toPublic(cfg: LeaderCfg, buckets: PortfolioBucket[], fills: Fill[]): LeaderOut {
  const cutoff = Date.now() - 30 * DAY_MS;
  // a best win must be a REAL position for this account — at least 1% of
  // current equity behind it, so a $19 dust fill never headlines the card
  const minBasis = Math.max(MIN_WIN_BASIS_USD, latestEquity(buckets) * 0.01);
  const bestWins = fills
    .filter((f) => f.time >= cutoff && Number(f.closedPnl) > 0)
    .map((f) => {
      const pnl = Number(f.closedPnl);
      const exitNotional = Number(f.px ?? 0) * Number(f.sz ?? 0);
      // cost basis of the closed size: exit value minus the gain for longs,
      // plus the gain for shorts (short profits mean a cheaper exit)
      const basis = f.dir?.includes('Short') ? exitNotional + pnl : exitNotional - pnl;
      return {
        // clean venue aliases: "xyz:SNDK" → "SNDK", spot indices "@107" → "SPOT"
        coin: f.coin.startsWith('@') ? 'SPOT' : f.coin.replace(/^[^:]*:/, ''),
        side: f.dir?.includes('Short') ? 'Short' : 'Long',
        pnlUsd: pnl,
        pnlPct: basis >= minBasis ? (pnl / basis) * 100 : 0,
        ts: Math.floor(f.time / 1000),
        basis,
      };
    })
    .filter((w) => w.basis >= minBasis)
    // the best operation of the month = highest return %, not raw dollars
    .sort((a, b) => b.pnlPct - a.pnlPct)
    .slice(0, 3)
    .map(({ basis: _basis, ...w }) => w);
  const series = {
    d1: windowSeries(buckets, 'day'),
    d7: windowSeries(buckets, 'week'),
    d30: windowSeries(buckets, 'month'),
    all: windowSeries(buckets, 'allTime'),
  };
  const pnl = {
    d1: windowPnl(series.d1),
    d7: windowPnl(series.d7),
    d30: windowPnl(series.d30),
    all: series.all.length ? (series.all[series.all.length - 1] ?? 0) : 0,
  };
  return {
    id: cfg.id,
    name: cfg.name,
    icon: cfg.icon,
    desc: cfg.desc,
    active: true, // leader strategies run continuously — on by default
    pnl,
    pnlPct: {
      d1: windowPct(buckets, 'day', pnl.d1),
      d7: windowPct(buckets, 'week', pnl.d7),
      d30: windowPct(buckets, 'month', pnl.d30),
      all: windowPct(buckets, 'allTime', pnl.all),
    },
    series,
    bestWins,
  };
}

export function registerLeadersRoutes(app: FastifyInstance): void {
  const config = loadLeadersConfig();
  let cache: { at: number; out: LeaderOut[] } | null = null;

  app.get('/leaders', async (_req, reply) => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache.out;
    const out: LeaderOut[] = await Promise.all(
      config.map(async (cfg) => {
        try {
          const [portfolio, fills] = await Promise.all([
            hlInfo({ type: 'portfolio', user: cfg.address }) as Promise<PortfolioBucket[]>,
            hlInfo({ type: 'userFills', user: cfg.address }) as Promise<Fill[]>,
          ]);
          return toPublic(cfg, portfolio, Array.isArray(fills) ? fills : []);
        } catch {
          // upstream hiccup — serve the shape with empty data, never fail the list
          return toPublic(cfg, [], []);
        }
      }),
    );
    // protagonists ranked by monthly return %, best first (user directive)
    out.sort((a, b) => b.pnlPct.d30 - a.pnlPct.d30);
    const parsed = LeadersResponseSchema.parse(out);
    // redaction guard: an address must never survive into the payload
    const raw = JSON.stringify(parsed).toLowerCase();
    for (const l of config) {
      if (raw.includes(l.address.toLowerCase())) {
        return reply.code(500).send({ error: 'redaction violation' });
      }
    }
    cache = { at: Date.now(), out: parsed };
    return parsed;
  });
}

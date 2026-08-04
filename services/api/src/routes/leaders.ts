// GET /leaders — live leader-strategy metrics tracked from Hyperliquid.
// The leader wallet addresses live in .keys/leaders.json (gitignored) and are
// SERVER-SIDE ONLY: a redaction guard hard-fails the response if any address
// ever appears in the serialized payload (same spirit as S9).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

interface LeaderCfg {
  id: number;
  name: string;
  icon: string;
  desc: string;
  address: string;
}

const HL = 'https://api.hyperliquid.xyz/info';
const CACHE_MS = 120_000;
const DAY_MS = 86_400_000;

const LeaderPublicSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    icon: z.string(),
    desc: z.string(),
    active: z.boolean(),
    pnl: z.object({ d1: z.number(), d7: z.number(), d30: z.number(), all: z.number() }).strict(),
    series: z
      .object({
        d1: z.array(z.number()),
        d7: z.array(z.number()),
        d30: z.array(z.number()),
        all: z.array(z.number()),
      })
      .strict(),
    bestWins: z
      .array(z.object({ coin: z.string(), pnlUsd: z.number(), ts: z.number() }).strict())
      .max(3),
  })
  .strict();
export const LeadersResponseSchema = z.array(LeaderPublicSchema);
type LeaderOut = z.infer<typeof LeaderPublicSchema>;

function loadConfig(): LeaderCfg[] {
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

async function hl(body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(HL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
  return res.json();
}

type PortfolioBucket = [string, { pnlHistory?: [number, string][] }];

function windowSeries(buckets: PortfolioBucket[], key: string): number[] {
  const b = buckets.find((x) => x[0] === key);
  const hist = b?.[1]?.pnlHistory ?? [];
  return hist.map(([, v]) => Number(v)).filter((n) => Number.isFinite(n));
}

function windowPnl(series: number[]): number {
  if (series.length === 0) return 0;
  return series[series.length - 1] - series[0];
}

interface Fill {
  time: number;
  coin: string;
  closedPnl: string;
}

/** exported for tests: builds the public shape — never includes the address */
export function toPublic(cfg: LeaderCfg, buckets: PortfolioBucket[], fills: Fill[]): LeaderOut {
  const cutoff = Date.now() - 30 * DAY_MS;
  const bestWins = fills
    .filter((f) => f.time >= cutoff && Number(f.closedPnl) > 0)
    .map((f) => ({
      // clean venue aliases: "xyz:SNDK" → "SNDK", spot indices "@107" → "SPOT"
      coin: f.coin.startsWith('@') ? 'SPOT' : f.coin.replace(/^[^:]*:/, ''),
      pnlUsd: Number(f.closedPnl),
      ts: Math.floor(f.time / 1000),
    }))
    .sort((a, b) => b.pnlUsd - a.pnlUsd)
    .slice(0, 3);
  const series = {
    d1: windowSeries(buckets, 'day'),
    d7: windowSeries(buckets, 'week'),
    d30: windowSeries(buckets, 'month'),
    all: windowSeries(buckets, 'allTime'),
  };
  return {
    id: cfg.id,
    name: cfg.name,
    icon: cfg.icon,
    desc: cfg.desc,
    active: true, // leader strategies run continuously — on by default
    pnl: {
      d1: windowPnl(series.d1),
      d7: windowPnl(series.d7),
      d30: windowPnl(series.d30),
      all: series.all.length ? series.all[series.all.length - 1] : 0,
    },
    series,
    bestWins,
  };
}

export function registerLeadersRoutes(app: FastifyInstance): void {
  const config = loadConfig();
  let cache: { at: number; out: LeaderOut[] } | null = null;

  app.get('/leaders', async (_req, reply) => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache.out;
    const out: LeaderOut[] = await Promise.all(
      config.map(async (cfg) => {
        try {
          const [portfolio, fills] = await Promise.all([
            hl({ type: 'portfolio', user: cfg.address }) as Promise<PortfolioBucket[]>,
            hl({ type: 'userFills', user: cfg.address }) as Promise<Fill[]>,
          ]);
          return toPublic(cfg, portfolio, Array.isArray(fills) ? fills : []);
        } catch {
          // upstream hiccup — serve the shape with empty data, never fail the list
          return toPublic(cfg, [], []);
        }
      }),
    );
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

// GET /strategies — INTERFACES §6. Public metrics + last completed trades only.
// S9: reads strategies registry, daily metrics, and completed round-trips —
// nothing else exists in this file's reach.
//
// Display identity joins .keys/strategies.json (gitignored): each row's `name`
// is rewritten from the registry and `leaderId` links the strategy to its HL
// leader on the Home tab. Leader pubkeys/keyfiles are SERVER-SIDE ONLY — the
// registry is projected to {sid,name,leaderId,riskBand} at load time and a
// redaction guard hard-fails the response if a pubkey ever survives into the
// payload (same spirit as routes/leaders.ts).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StrategyPublic } from '@rexfun/shared';
import type { Db } from '../db.js';
import { StrategiesResponseSchema } from '../schema.js';

interface RegistryEntry {
  sid: number;
  name: string;
  leaderId?: number;
  riskBand: 0 | 1 | 2;
}

interface RegistryLoad {
  entries: RegistryEntry[];
  /** leader pubkeys + keyfiles — kept ONLY for the redaction guard, never served */
  secrets: string[];
}

export function loadStrategiesRegistry(): RegistryLoad {
  const path =
    process.env.STRATEGIES_PATH ?? resolve(process.cwd(), '../../.keys/strategies.json');
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      strategies?: {
        sid?: number;
        name?: string;
        leaderId?: number;
        riskBand?: number;
        leader?: string;
        keyfile?: string;
      }[];
    };
    const entries: RegistryEntry[] = [];
    const secrets: string[] = [];
    for (const s of raw.strategies ?? []) {
      if (typeof s.sid !== 'number' || typeof s.name !== 'string') continue;
      entries.push({
        sid: s.sid,
        name: s.name,
        ...(typeof s.leaderId === 'number' ? { leaderId: s.leaderId } : {}),
        riskBand: (s.riskBand === 0 || s.riskBand === 1 || s.riskBand === 2 ? s.riskBand : 2) as
          | 0
          | 1
          | 2,
      });
      if (typeof s.leader === 'string' && s.leader.length > 0) secrets.push(s.leader);
      if (typeof s.keyfile === 'string' && s.keyfile.length > 0) secrets.push(s.keyfile);
    }
    return { entries, secrets };
  } catch {
    return { entries: [], secrets: [] }; // no registry — DB rows serve as-is
  }
}

export function registerStrategiesRoutes(app: FastifyInstance, db: Db): void {
  const registry = loadStrategiesRegistry();
  const bySid = new Map(registry.entries.map((e) => [e.sid, e]));

  app.get('/strategies', async (_req, reply) => {
    const seen = new Set<number>();
    const out: StrategyPublic[] = db.listStrategies().map((s) => {
      seen.add(s.id);
      const m = db.latestMetrics(s.id);
      const reg = bySid.get(s.id);
      const riskBand = (s.risk_band === 0 || s.risk_band === 1 || s.risk_band === 2
        ? s.risk_band
        : 2) as 0 | 1 | 2;
      return {
        id: s.id,
        name: reg?.name ?? s.name,
        ...(reg?.leaderId !== undefined ? { leaderId: reg.leaderId } : {}),
        riskBand,
        roi7d: m.roi_7d ?? 0,
        winRate: m.win_rate ?? 0,
        capacityPct: s.max_aum > 0 ? s.current_aum / s.max_aum : 0,
        active: s.active === 1,
        accepting: s.accepting === 1,
        spark: db.sparkForStrategy(s.id),
        spark30: db.sparkForStrategy(s.id, Math.floor(Date.now() / 1000), 30),
        lastTrades: db.lastTradesForStrategy(s.id, 10),
      };
    });
    // registry sids the engine hasn't reconciled into the DB yet: serve a
    // synthetic row so the tab always mirrors all 5 leaders
    for (const reg of registry.entries) {
      if (seen.has(reg.sid)) continue;
      out.push({
        id: reg.sid,
        name: reg.name,
        ...(reg.leaderId !== undefined ? { leaderId: reg.leaderId } : {}),
        riskBand: reg.riskBand,
        roi7d: 0,
        winRate: 0,
        capacityPct: 0,
        active: true,
        accepting: true,
        spark: [],
        spark30: [],
        lastTrades: [],
      });
    }
    out.sort((a, b) => a.id - b.id);
    const parsed = StrategiesResponseSchema.parse(out);
    // redaction guard: no leader pubkey / keyfile may survive into the payload
    const raw = JSON.stringify(parsed);
    for (const secret of registry.secrets) {
      if (raw.includes(secret)) {
        return reply.code(500).send({ error: 'redaction violation' });
      }
    }
    return parsed;
  });
}

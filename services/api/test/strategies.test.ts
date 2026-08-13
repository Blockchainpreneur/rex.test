// GET /strategies display join — the tab must mirror the 5 HL leaders:
// names/leaderIds come from .keys/strategies.json, DB rows carry the metrics,
// registry sids missing from the DB serve synthetic rows, and NO leader
// pubkey/keyfile ever reaches the payload (S9 spirit + redaction guard).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/db.js';
import { registerStrategiesRoutes } from '../src/routes/strategies.js';

const REGISTRY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../.keys/strategies.json',
);
process.env.STRATEGIES_PATH = REGISTRY_PATH;

interface RegistryFile {
  strategies: { sid: number; name: string; leaderId: number; leader: string; keyfile: string }[];
}
const registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as RegistryFile;

const EXPECTED_NAMES: Record<number, string> = {
  1: 'Vector',
  2: 'Titan',
  3: 'Nova',
  4: 'Pulse',
  5: 'Drift',
};
const EXPECTED_LEADER_IDS: Record<number, number> = { 1: 101, 2: 104, 3: 105, 4: 102, 5: 103 };

let app: FastifyInstance;
let db: Db;

beforeEach(async () => {
  db = new Db(':memory:');
  // engine-owned table: simulate the reconciler having mirrored sids 1–3 from
  // chain with the ORIGINAL on-chain names + real leader pubkeys
  db.raw.exec(`
    CREATE TABLE strategies(
      id INTEGER PRIMARY KEY, leader TEXT, name TEXT, risk_band INTEGER,
      max_aum INTEGER, current_aum INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1, accepting INTEGER DEFAULT 1);
  `);
  const ins = db.raw.prepare(
    'INSERT INTO strategies(id, leader, name, risk_band, max_aum, current_aum) VALUES (?,?,?,?,?,?)',
  );
  const chainNames: Record<number, string> = { 1: 'Momentum', 2: 'Breakout', 3: 'Degen' };
  for (const sid of [1, 2, 3]) {
    const reg = registry.strategies.find((s) => s.sid === sid);
    ins.run(sid, reg?.leader ?? 'x', chainNames[sid], sid - 1, 1_000_000_000, 400_000_000);
  }
  app = Fastify();
  registerStrategiesRoutes(app, db);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
});

describe('GET /strategies — 5-leader mirror', () => {
  it('returns 5 rows named Vector/Titan/Nova/Pulse/Drift with the canonical leaderIds', async () => {
    const res = await app.inject({ method: 'GET', url: '/strategies' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id: number; name: string; leaderId?: number }[];
    expect(body).toHaveLength(5);
    expect(body.map((s) => s.id)).toEqual([1, 2, 3, 4, 5]);
    for (const row of body) {
      expect(row.name).toBe(EXPECTED_NAMES[row.id]);
      expect(row.leaderId).toBe(EXPECTED_LEADER_IDS[row.id]);
      expect([101, 102, 103, 104, 105]).toContain(row.leaderId);
    }
  });

  it('DB rows keep their on-chain metrics; missing sids serve the synthetic shape', async () => {
    const res = await app.inject({ method: 'GET', url: '/strategies' });
    const body = res.json() as Record<string, unknown>[];
    const s1 = body.find((s) => s.id === 1);
    expect(s1?.capacityPct).toBeCloseTo(0.4); // 400M / 1000M from the DB row
    for (const sid of [4, 5]) {
      const synth = body.find((s) => s.id === sid);
      expect(synth).toMatchObject({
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
  });

  it('payload never contains any leader pubkey or keyfile from the registry', async () => {
    const res = await app.inject({ method: 'GET', url: '/strategies' });
    const raw = res.body;
    expect(registry.strategies.length).toBeGreaterThanOrEqual(5);
    for (const s of registry.strategies) {
      expect(s.leader.length).toBeGreaterThan(30); // sanity: real base58 pubkeys loaded
      expect(raw.includes(s.leader), `payload leaks leader pubkey of sid ${s.sid}`).toBe(false);
      expect(raw.includes(s.keyfile), `payload leaks keyfile of sid ${s.sid}`).toBe(false);
    }
  });
});

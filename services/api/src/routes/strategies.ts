// GET /strategies — INTERFACES §6. Public metrics + last completed trades only.
// S9: reads strategies registry, daily metrics, and completed round-trips —
// nothing else exists in this file's reach.
import type { FastifyInstance } from 'fastify';
import type { StrategyPublic } from '@rexfun/shared';
import type { Db } from '../db.js';
import { StrategiesResponseSchema } from '../schema.js';

export function registerStrategiesRoutes(app: FastifyInstance, db: Db): void {
  app.get('/strategies', async () => {
    const out: StrategyPublic[] = db.listStrategies().map((s) => {
      const m = db.latestMetrics(s.id);
      const riskBand = (s.risk_band === 0 || s.risk_band === 1 || s.risk_band === 2
        ? s.risk_band
        : 2) as 0 | 1 | 2;
      return {
        id: s.id,
        name: s.name,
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
    return StrategiesResponseSchema.parse(out);
  });
}

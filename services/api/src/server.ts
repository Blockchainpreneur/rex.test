// Rex.fun API — Fastify on API_PORT (4100). Reader of the engine's sqlite
// mirror + tx-prepare + WS stream. One RW connection; the API writes ONLY
// referrals / claims / vaults-upsert (see src/db.ts header).
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { Chain } from './chain.js';
import { Db } from './db.js';
import { DB_ABS_PATH, ENV } from './env.js';
import { registerActivityRoutes } from './routes/activity.js';
import { registerPrepareRoutes } from './routes/prepare.js';
import { registerReferralsRoutes } from './routes/referrals.js';
import { loadStrategiesRegistry, registerStrategiesRoutes } from './routes/strategies.js';
import { registerLeadersRoutes } from './routes/leaders.js';
import { registerVaultRoutes } from './routes/vault.js';
import { registerHlRoutes, startHlMirror } from './hl/engine.js';
import { buildFundOperator } from './fund/operator.js';
import { installJsonBodyParser } from './jsonBodyParser.js';
import { registerStream } from './ws.js';

async function main(): Promise<void> {
  const app = Fastify({ logger: true });

  // Tolerate an EMPTY application/json body (bodyless POSTs like
  // /fund/withdraw/:wallet + the same-origin proxy's default content-type).
  installJsonBodyParser(app);

  await app.register(cors, {
    // comma-separated allowlist; deployed web origins (e.g. https://rex.fun)
    // are added via WEB_ORIGINS without touching code.
    origin: (process.env.WEB_ORIGINS ?? 'http://localhost:3000')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    methods: ['GET', 'POST'],
  });
  await app.register(websocket);
  // Per-IP ceiling: /tx/prepare hits the RPC and /leaders//hl fan out to
  // Hyperliquid — without a limit any anonymous client can burn the quota.
  // 300/min is ~10× the heaviest legitimate client (10s polling × a few tabs).
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });

  const db = new Db(DB_ABS_PATH);
  // trade rows display the registry name for their sid (coherent with the
  // renamed strategy cards; e.g. on-chain "Momentum" renders as "Vector")
  db.setDisplayNames(new Map(loadStrategiesRegistry().entries.map((e) => [e.sid, e.name])));
  const chain = new Chain();

  registerStrategiesRoutes(app, db);
  registerLeadersRoutes(app);
  // §2.4b: USDC half of deposits + live leader-copy mirror (shared balance)
  registerHlRoutes(app, db.raw);
  if (process.env.HL_MIRROR !== '0') startHlMirror(db.raw);
  registerVaultRoutes(app, db, chain);
  registerActivityRoutes(app, db);
  registerReferralsRoutes(app, db, chain);
  registerPrepareRoutes(app, db, chain);
  registerStream(app, db, chain);

  // M6 mainnet fund (PRD-MAINNET): routes serve on mainnet or under the UI
  // dev flag; money loops arm only behind NETWORK=mainnet + MAINNET_CONFIRM=1
  // + provisioned keys (see fund/operator.ts arming model).
  if (ENV.NETWORK === 'mainnet' || process.env.FUND_UI_DEV === '1') {
    const fund = buildFundOperator();
    fund.registerRoutes(app);
    const armed = fund.start();
    app.log.info({ fund: armed }, 'fund operator');
  }

  app.get('/health', async () => ({ ok: true, network: ENV.NETWORK }));

  const close = async (): Promise<void> => {
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void close());
  process.on('SIGTERM', () => void close());

  await app.listen({ port: ENV.API_PORT, host: '0.0.0.0' });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

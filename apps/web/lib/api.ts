// Typed fetchers over the frozen INTERFACES.md §6 API shapes.
// All response types come from @rexfun/shared — the schema cannot represent
// open positions or REX (S9); nothing here re-widens them.

import type {
  HlPoolPublic,
  LeaderPublic,
  StrategyPublic,
  VaultPublic,
  TradePublic,
  ReferralsPublic,
  PrepareKind,
} from '@rexfun/shared';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4100';

/* ── runtime beacon — self-healing API endpoint resolution ─────────────────
   The devnet API is reachable through an ephemeral tunnel; when it rotates,
   the ops watchdog publishes the fresh URL to this gist. Clients re-resolve
   at load and on any request failure, so a tunnel death heals in <60s
   without a redeploy. Skipped on localhost (dev + e2e run against mocks). */
const BEACON_URL =
  'https://gist.githubusercontent.com/Blockchainpreneur/4c4c3bd72135e51918429ba0e41eb715/raw/rex-beacon.json';

let wsBase: string | null = process.env.NEXT_PUBLIC_WS_URL ?? null;
let beaconAt = 0;

const WS_ALLOWED_SUFFIXES = (process.env.NEXT_PUBLIC_WS_SUFFIXES ?? '.trycloudflare.com,.rex.fun')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function wsHostAllowed(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== 'wss:') return false;
    return WS_ALLOWED_SUFFIXES.some((s) => url.hostname === s.replace(/^\./, '') || url.hostname.endsWith(s));
  } catch {
    return false;
  }
}

const isLocalHost = (): boolean =>
  typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location.hostname);

/** Deployed clients go through the same-origin /api/rex proxy — client DNS
 *  never touches the tunnel hostname. Localhost (dev + e2e mocks) stays direct. */
function apiRoot(): string {
  if (typeof window === 'undefined' || isLocalHost()) return API_URL;
  return '/api/rex';
}

async function resolveBeacon(force = false): Promise<void> {
  if (typeof window === 'undefined' || isLocalHost()) return;
  const now = Date.now();
  if (!force && now - beaconAt < 55_000) return;
  beaconAt = now;
  try {
    // minute-bucketed query param busts the raw CDN cache
    const res = await fetch(`${BEACON_URL}?t=${Math.floor(now / 60_000)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return;
    const j = (await res.json()) as { api?: string; ws?: string };
    // Beacon payload is untrusted (gist): only allowlisted tunnel/app hosts
    // may become the WS base — a hijacked gist must not redirect clients.
    if (typeof j.ws === 'string' && wsHostAllowed(j.ws)) {
      wsBase = j.ws; // WS goes direct (serverless can't proxy sockets); polling covers if DNS fails
    }
  } catch {
    // beacon unreachable — keep the current base
  }
}
if (typeof window !== 'undefined') void resolveBeacon(true);

/** Live WS endpoint — follows the beacon when it rotates. */
export function currentWsUrl(): string {
  return wsBase ?? API_URL.replace(/^http/, 'ws');
}

export interface ActivityPage {
  items: TradePublic[];
  nextCursor: string | null;
}

export interface PreparedTx {
  txBase64: string;
  blockhash: string;
  lastValidBlockHeight: number;
}

async function getOnce<T>(path: string): Promise<T> {
  // fail fast when the API edge is unreachable — the UI degrades to an
  // offline state instead of shimmering forever
  const res = await fetch(`${apiRoot()}${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(14_000),
  });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return res.json() as Promise<T>;
}

async function get<T>(path: string): Promise<T> {
  try {
    return await getOnce<T>(path);
  } catch (e) {
    // endpoint may have rotated — re-resolve the beacon and retry once
    await resolveBeacon(true);
    try {
      return await getOnce<T>(path);
    } catch {
      throw e;
    }
  }
}

export const getStrategies = () => get<StrategyPublic[]>('/strategies');
export const getLeaders = () => get<LeaderPublic[]>('/leaders');
export const getHl = (owner: string) => get<HlPoolPublic>(`/hl/${owner}`);
export const getVault = (owner: string) => get<VaultPublic>(`/vault/${owner}`);
export const getActivity = (owner: string, cursor?: string) =>
  get<ActivityPage>(`/activity/${owner}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
export const getReferrals = (owner: string) => get<ReferralsPublic>(`/referrals/${owner}`);

export async function prepareTx(
  kind: PrepareKind,
  owner: string,
  params: Record<string, unknown>,
): Promise<PreparedTx> {
  const res = await fetch(`${apiRoot()}/tx/prepare`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, owner, params }),
  });
  if (!res.ok) throw new Error(`POST /tx/prepare (${kind}) → ${res.status}`);
  return res.json() as Promise<PreparedTx>;
}

/** First-ever wallet connect binds the stored referral (PRD §6.4).
 *  Server is authoritative: existing wallets never re-bind; errors are non-fatal. */
export async function bindReferral(wallet: string, code: string): Promise<void> {
  try {
    await fetch(`${apiRoot()}/referrals/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wallet, code }),
    });
  } catch {
    // never block connect on referral binding
  }
}

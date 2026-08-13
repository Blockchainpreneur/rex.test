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
  if (!res.ok) {
    // Surface the API's real reason ('missing param: …', 'REX pool
    // unavailable') — sheets render e.message directly to the user.
    let msg = '';
    try {
      msg = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* non-JSON body */
    }
    throw new Error(msg || `POST /tx/prepare (${kind}) → ${res.status}`);
  }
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

/* ── M6 mainnet fund (PRD-MAINNET §6.1) ─────────────────────────────────── */

/** Custodial fund mode — mainnet product surface (deposit address + dual
 *  balances + withdraw pipeline). OFF unless explicitly enabled at build. */
// Build-time flag; the localStorage override exists ONLY so Playwright can
// exercise the fund surface against mocked routes without a rebuild — it
// exposes no data by itself (every /fund call still goes to the API).
export const FUND_MODE =
  process.env.NEXT_PUBLIC_FUND_MODE === '1' ||
  (typeof window !== 'undefined' && window.localStorage?.getItem('rex-fund-mode') === '1');

/** Single build-time mainnet predicate, shared by Providers (connection),
 *  store (SOL price refresh) and any USD-conversion gate — so they can never
 *  diverge (a FUND_MODE build with NETWORK unset must still be treated as
 *  mainnet everywhere, or the SOL price freezes at its bootstrap and every USD
 *  figure that multiplies by it is wrong). Env-only: identical on server+client. */
export const IS_MAINNET =
  process.env.NEXT_PUBLIC_FUND_MODE === '1' || process.env.NEXT_PUBLIC_NETWORK === 'mainnet';

export interface FundAddress {
  depositAddress: string;
  accepts: string[];
  depositCapUsd: number;
  /** Server's minimum accepted deposit (SOL) — below it the deposit parks. */
  minDepositSol?: number;
}
export interface FundBalances {
  tradingUsd: number;
  rexUnits: string;
  /** The user's real $REX token quantity (6-dec) — what lands in Phantom. */
  rexAmount: number;
  rexUsd: number;
  /** Sub-$5 trade halves waiting in the deposit buffer for the HL minimum —
   *  the user's money, counted in every total (never invisible). */
  bufferedUsd: number;
  pendingDeposits: number;
}
export interface FundDepositRow {
  sig: string;
  mint: string;
  amountRaw: string;
  tradeLeg: string;
  rexLeg: string;
  at: number;
}
export interface FundWithdrawalRow {
  id: string;
  state: string;
  amount_usd: number | null;
  created_at_ms: number;
}

// The invitee's referral code (from the /r/<code> cookie, mirrored to
// localStorage) must ride the FIRST /fund/address call so the API can PARK it
// as a pending referral (§7.2). Binding itself is attempted server-side at
// first funding, gated by the §7.7.2 on-chain anti-abuse scan — never here.
// Without this, the custodial-fund referrer (the one that pays the 5% §7.5)
// never gets set and referral payouts silently stay at zero.
function storedRefCode(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const m = document.cookie.match(/(?:^|;\s*)rex_ref=([^;]+)/);
    if (m?.[1]) return decodeURIComponent(m[1]);
    return window.localStorage?.getItem('rex_ref') ?? null;
  } catch {
    return null;
  }
}
export const getFundAddress = (o: string) => {
  const ref = storedRefCode();
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  return get<FundAddress>(`/fund/address/${o}${q}`);
};
export const getFundBalances = (o: string) => get<FundBalances>(`/fund/balances/${o}`);
/** §6.1 v2 — the ONE live copy strategy: the fund's own aggregate positions +
 *  recent fills, real-time. Copy runs by itself (autopilot) — no activation. */
export interface FundStrategyPosition {
  coin: string;
  side: 'long' | 'short';
  size: number;
  entryPx: number;
  markPx: number;
  unrealizedUsd: number;
}
export interface FundStrategyFill {
  coin: string;
  side: 'buy' | 'sell';
  size: number;
  px: number;
  timeMs: number;
}
export interface FundStrategy {
  name: string;
  autopilot: boolean;
  live: boolean;
  equityUsd: number;
  positions: FundStrategyPosition[];
  fills: FundStrategyFill[];
}
export const getFundStrategy = () => get<FundStrategy>('/fund/strategy');
export const getFundDeposits = (o: string) => get<FundDepositRow[]>(`/fund/deposits/${o}`);
export const getFundWithdrawals = (o: string) =>
  get<FundWithdrawalRow[]>(`/fund/withdrawals/${o}`);

export async function requestFundWithdraw(o: string): Promise<{ withdrawalId: string }> {
  // Explicit body: the same-origin proxy stamps content-type:application/json,
  // and an EMPTY json body 400s at the API. All args are in the URL; send `{}`.
  const res = await fetch(`${apiRoot()}/fund/withdraw/${o}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const body = (await res.json().catch(() => ({}))) as { withdrawalId?: string; error?: string };
  if (!res.ok) throw new Error(body.error ?? `withdraw request → ${res.status}`);
  return { withdrawalId: body.withdrawalId! };
}

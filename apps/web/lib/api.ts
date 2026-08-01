// Typed fetchers over the frozen INTERFACES.md §6 API shapes.
// All response types come from @rexfun/shared — the schema cannot represent
// open positions or REX (S9); nothing here re-widens them.

import type {
  StrategyPublic,
  VaultPublic,
  TradePublic,
  ReferralsPublic,
  PrepareKind,
} from '@rexfun/shared';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4100';

export interface ActivityPage {
  items: TradePublic[];
  nextCursor: string | null;
}

export interface PreparedTx {
  txBase64: string;
  blockhash: string;
  lastValidBlockHeight: number;
}

async function get<T>(path: string): Promise<T> {
  // fail fast when the API edge is unreachable — the UI degrades to an
  // offline state instead of shimmering forever
  const res = await fetch(`${API_URL}${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return res.json() as Promise<T>;
}

export const getStrategies = () => get<StrategyPublic[]>('/strategies');
export const getVault = (owner: string) => get<VaultPublic>(`/vault/${owner}`);
export const getActivity = (owner: string, cursor?: string) =>
  get<ActivityPage>(`/activity/${owner}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
export const getReferrals = (owner: string) => get<ReferralsPublic>(`/referrals/${owner}`);

export async function prepareTx(
  kind: PrepareKind,
  owner: string,
  params: Record<string, unknown>,
): Promise<PreparedTx> {
  const res = await fetch(`${API_URL}/tx/prepare`, {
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
    await fetch(`${API_URL}/referrals/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wallet, code }),
    });
  } catch {
    // never block connect on referral binding
  }
}

// Same-origin proxy to the devnet API. The client calls /api/rex/* on its own
// domain; this handler resolves the current tunnel from the beacon gist and
// forwards. Client DNS never sees the tunnel hostname (some ISP resolvers
// fail on fresh trycloudflare subdomains — root cause of "Connection lost").
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

const BEACON =
  'https://gist.githubusercontent.com/Blockchainpreneur/4c4c3bd72135e51918429ba0e41eb715/raw/rex-beacon.json';

// The beacon gist is writable by one GitHub account — treat its payload as
// UNTRUSTED input. Only hosts on this suffix allowlist may become the
// upstream; a hijacked gist can rotate tunnels, never exfiltrate to an
// arbitrary attacker host that could serve malicious sign-this transactions.
const ALLOWED_SUFFIXES = (process.env.REX_UPSTREAM_SUFFIXES ?? '.trycloudflare.com,.rex.fun')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function allowedUpstream(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    const h = url.hostname;
    return ALLOWED_SUFFIXES.some((s) => h === s.replace(/^\./, '') || h.endsWith(s));
  } catch {
    return false;
  }
}

let cached: { api: string; at: number } | null = null;

async function upstream(): Promise<string> {
  if (cached && Date.now() - cached.at < 30_000) return cached.api;
  const res = await fetch(`${BEACON}?t=${Math.floor(Date.now() / 60_000)}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(6_000),
  });
  const j = (await res.json()) as { api?: string };
  if (typeof j.api !== 'string' || !allowedUpstream(j.api)) {
    throw new Error('beacon unreadable or host not allowlisted');
  }
  cached = { api: j.api, at: Date.now() };
  return j.api;
}

async function proxy(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await params;
  try {
    const base = await upstream();
    const url = `${base}/${path.map(encodeURIComponent).join('/')}${req.nextUrl.search}`;
    const init: RequestInit = {
      method: req.method,
      headers: { 'content-type': req.headers.get('content-type') ?? 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    };
    if (req.method === 'POST') init.body = await req.text();
    const res = await fetch(url, init);
    return new Response(await res.text(), {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
    });
  } catch {
    return Response.json({ error: 'upstream unreachable' }, { status: 502 });
  }
}

export { proxy as GET, proxy as POST };

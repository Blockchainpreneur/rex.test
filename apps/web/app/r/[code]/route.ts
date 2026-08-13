// rex.fun/r/{code} — referral landing (PRD §6.4).
// Sets the rex_ref cookie and redirects to /; the client mirrors the cookie into
// localStorage. Binding happens server-side on first-ever wallet connect.

import { NextResponse, type NextRequest } from 'next/server';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code } = await params;
  const safe = (code ?? '').replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, 16); // base58 only
  const res = NextResponse.redirect(new URL('/', req.url));
  if (safe) {
    res.cookies.set('rex_ref', safe, {
      path: '/',
      maxAge: 60 * 60 * 24 * 30, // §7.2 attribution TTL = 30 days (ATTRIBUTION_TTL_DAYS)
      sameSite: 'lax',
    });
  }
  return res;
}

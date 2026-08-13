#!/usr/bin/env node
// Mainnet reachability smoke test — the fast, auditable check for the
// "Connection lost" symptom. Hits the real endpoints the app depends on and
// prints a per-endpoint verdict so you know EXACTLY what's up vs down.
//
// Usage:
//   node scripts/mainnet-smoke.mjs <API_URL> <OWNER_PUBKEY>
// Example:
//   node scripts/mainnet-smoke.mjs https://your-api.example.com 7xKX...pump
//
// Exit code 0 = every critical endpoint responded; non-zero = something's down.

const [, , apiUrlArg, owner] = process.argv;
if (!apiUrlArg || !owner) {
  console.error('usage: node scripts/mainnet-smoke.mjs <API_URL> <OWNER_PUBKEY>');
  process.exit(2);
}
const base = apiUrlArg.replace(/\/$/, '');

const CHECKS = [
  { path: '/health', critical: true, want: (j) => j && j.ok === true, note: 'API process alive' },
  { path: '/strategies', critical: false, want: (j) => Array.isArray(j), note: 'devnet product route' },
  { path: '/leaders', critical: false, want: (j) => Array.isArray(j), note: 'devnet product route' },
  { path: `/vault/${owner}`, critical: false, want: (j) => j && 'exists' in j, note: 'devnet vault (chain RPC) — may 500 on a throttled RPC; the app tolerates this in FUND_MODE' },
  { path: `/fund/address/${owner}`, critical: true, want: (j) => j && typeof j.depositAddress === 'string', note: 'CUSTODIAL deposit address — the real fund surface' },
  { path: `/fund/balances/${owner}`, critical: true, want: (j) => j && 'rexUnits' in j, note: 'CUSTODIAL balances (ledger) — must work even if /vault 500s' },
];

const ANSI = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m', x: '\x1b[0m' };
let criticalFail = false;

console.log(`\n▸ REX mainnet smoke — ${base}\n`);
for (const c of CHECKS) {
  const url = `${base}${c.path}`;
  let line;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON */
    }
    const ok = res.ok && c.want(body);
    const tag = ok ? `${ANSI.g}PASS${ANSI.x}` : `${ANSI.r}FAIL${ANSI.x}`;
    const detail = ok ? '' : `${ANSI.d}(status ${res.status}${body?.error ? `, "${body.error}"` : ''})${ANSI.x}`;
    line = `  ${tag}  ${c.path}  ${detail}`;
    if (!ok && c.critical) criticalFail = true;
  } catch (e) {
    line = `  ${ANSI.r}FAIL${ANSI.x}  ${c.path}  ${ANSI.d}(${e instanceof Error ? e.message : 'unreachable'})${ANSI.x}`;
    if (c.critical) criticalFail = true;
  }
  console.log(line);
  console.log(`        ${ANSI.d}${c.note}${ANSI.x}`);
}

console.log('');
if (criticalFail) {
  console.log(`${ANSI.r}✗ CRITICAL endpoint(s) down.${ANSI.x} Likely: API not running, cloudflared tunnel dead,`);
  console.log(`  or NEXT_PUBLIC_API_URL/beacon points at the wrong host. Fix that first — this is the`);
  console.log(`  real cause of "Connection lost". (A /vault FAIL alone is tolerated by the app in FUND_MODE.)\n`);
  process.exit(1);
}
console.log(`${ANSI.g}✓ All critical endpoints healthy.${ANSI.x} If the app still shows "Connection lost",`);
console.log(`  the web build isn't FUND_MODE (rebuild with NEXT_PUBLIC_FUND_MODE=1) or is hitting a`);
console.log(`  different API host than the one tested here.\n`);

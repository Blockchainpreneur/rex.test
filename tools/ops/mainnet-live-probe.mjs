// AUTONOMOUS mainnet liveness + routability probe for the 4 money flows.
// Proves — on REAL mainnet, spending nothing — that every external dependency
// each flow calls is live and functional. Read-only + a real Jupiter route quote.
import { createRequire } from 'node:module';
const require = createRequire('/Users/macbook/code/rexfun/services/api/package.json');
const { Connection, PublicKey } = require('@solana/web3.js');

const SOL_RPC = process.env.PROBE_SOL_RPC || 'https://api.mainnet-beta.solana.com';
const ARB_RPC = 'https://arb1.arbitrum.io/rpc';
const A = {
  REX: 'CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump',
  SOL: 'So11111111111111111111111111111111111111112',
  USDC_SOL: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDC_ARB: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  CCTP_SOL_MT: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
  CCTP_SOL_TMM: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
  CCTP_ARB_MT: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
  CCTP_ARB_TMM: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
};
const JUP = 'https://lite-api.jup.ag/swap/v1';
const IRIS = 'https://iris-api.circle.com';
const HL = 'https://api.hyperliquid.xyz';
const results = [];
const rec = (flow, name, pass, detail) => { results.push({ flow, name, pass, detail }); };
const c = new Connection(SOL_RPC, 'confirmed');

async function solProgram(name, id, flow) {
  try { const i = await c.getAccountInfo(new PublicKey(id));
    rec(flow, name, !!i && i.executable, i ? `executable=${i.executable} owner=${i.owner.toBase58().slice(0,8)}` : 'absent'); }
  catch (e) { rec(flow, name, false, 'err:' + e.message); }
}
async function solMint(name, id, flow) {
  try { const i = await c.getParsedAccountInfo(new PublicKey(id));
    const d = i.value?.data?.parsed?.info;
    rec(flow, name, !!i.value, i.value ? `decimals=${d?.decimals} supply=${d?.supply?.slice?.(0,6)}…` : 'absent'); }
  catch (e) { rec(flow, name, false, 'err:' + e.message); }
}
async function evmCode(name, addr, flow) {
  try { const r = await fetch(ARB_RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [addr, 'latest'] }) });
    const j = await r.json(); const code = j.result || '0x';
    rec(flow, name, code.length > 2, `code=${code.length} bytes`); }
  catch (e) { rec(flow, name, false, 'err:' + e.message); }
}

// ── FLOW 7 — REX buy: real Jupiter route SOL→REX on mainnet ──
try {
  const url = `${JUP}/quote?inputMint=${A.SOL}&outputMint=${A.REX}&amount=100000000&slippageBps=100&restrictIntermediateTokens=true`;
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  const ok = r.ok && j.outAmount && Number(j.outAmount) > 0;
  const rex = ok ? (Number(j.outAmount) / 1e6).toLocaleString() : '—';
  const route = ok ? (j.routePlan || []).map(p => p.swapInfo?.label).filter(Boolean).join('→') : '';
  rec('7 REX-buy', 'Jupiter mainnet quote 0.1 SOL→$REX', ok, ok ? `≈ ${rex} REX via ${route || 'route'} (impact ${j.priceImpactPct})` : `HTTP ${r.status}`);
} catch (e) { rec('7 REX-buy', 'Jupiter mainnet quote', false, 'err:' + e.message); }

await solMint('$REX mint (Token-2022)', A.REX, '7 REX-buy');
await solMint('USDC-SOL mint', A.USDC_SOL, '8 CCTP');

// ── FLOW 8 — CCTP burn(Solana)→mint(Arbitrum) ──
await solProgram('CCTP Solana MessageTransmitterV2', A.CCTP_SOL_MT, '8 CCTP');
await solProgram('CCTP Solana TokenMessengerMinterV2', A.CCTP_SOL_TMM, '8 CCTP');
await evmCode('CCTP Arbitrum MessageTransmitterV2', A.CCTP_ARB_MT, '8 CCTP');
await evmCode('CCTP Arbitrum TokenMessengerV2', A.CCTP_ARB_TMM, '8 CCTP');
await evmCode('USDC Arbitrum (native)', A.USDC_ARB, '8 CCTP');
try { const r = await fetch(`${IRIS}/v2/messages/5?transactionHash=0x0000000000000000000000000000000000000000000000000000000000000000`, { signal: AbortSignal.timeout(12000) });
  rec('8 CCTP', 'Circle Iris attestation API', r.status > 0 && r.status < 500, `HTTP ${r.status} (reachable)`); }
catch (e) { rec('8 CCTP', 'Circle Iris attestation API', false, 'err:' + e.message); }

// ── FLOW 8/10 — Arbitrum chain ──
try { const r = await fetch(ARB_RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
  const j = await r.json(); rec('8 CCTP', 'Arbitrum One RPC', j.result === '0xa4b1', `chainId=${j.result} (expect 0xa4b1=42161)`); }
catch (e) { rec('8 CCTP', 'Arbitrum One RPC', false, 'err:' + e.message); }

// ── FLOW 10/11 — Hyperliquid mainnet ──
try { const r = await fetch(`${HL}/info`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'meta' }), signal: AbortSignal.timeout(12000) });
  const j = await r.json(); const n = j?.universe?.length || 0;
  rec('10 HL', 'Hyperliquid mainnet /info meta', n > 0, `${n} perp markets live`); }
catch (e) { rec('10 HL', 'Hyperliquid mainnet /info meta', false, 'err:' + e.message); }
try { const r = await fetch(`${HL}/info`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }), signal: AbortSignal.timeout(12000) });
  const j = await r.json(); const n = Object.keys(j || {}).length;
  rec('10 HL', 'Hyperliquid mainnet /info allMids', n > 0, `${n} live mid prices`); }
catch (e) { rec('10 HL', 'Hyperliquid mainnet /info allMids', false, 'err:' + e.message); }

// ── report ──
const pass = results.filter(r => r.pass).length;
console.log(`\n▸ MAINNET LIVE PROBE — ${SOL_RPC}\n`);
for (const r of results) console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  [flow ${r.flow}]  ${r.name}\n        ${r.detail}`);
console.log(`\n  ${pass}/${results.length} live-mainnet checks passed\n`);
process.exit(pass === results.length ? 0 : 1);

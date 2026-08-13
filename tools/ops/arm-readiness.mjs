// READ-ONLY mainnet arming-readiness audit. Prints ONLY public data:
// public keys/addresses + on-chain balances + REX mint facts. Never prints
// or persists any secret. Uses public mainnet RPCs (read-only).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire('/Users/macbook/code/rexfun/services/api/package.json');
const { Connection, PublicKey, Keypair } = require('@solana/web3.js');

const ROOT = '/Users/macbook/code/rexfun';
const KEYS = path.join(ROOT, '.keys', 'mainnet');
// load REX_MINT from env.local (public info) without printing other secrets
const envRaw = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
const REX_MINT = (envRaw.match(/^REX_MINT=(.*)$/m)?.[1] || '').trim();
const SOL_RPC = 'https://api.mainnet-beta.solana.com';
const ARB_RPC = 'https://arb1.arbitrum.io/rpc';

function solPubFromFile(f) {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(KEYS, f), 'utf8'));
    if (Array.isArray(arr)) return Keypair.fromSecretKey(Uint8Array.from(arr)).publicKey.toBase58();
    if (arr && arr.publicKey) return String(arr.publicKey); // some stores keep pub alongside
  } catch (e) { return `ERR:${e.message}`; }
  return 'UNKNOWN_FORMAT';
}
function evmAddrFromFile(f) {
  try {
    const raw = fs.readFileSync(path.join(KEYS, f), 'utf8').trim();
    let obj; try { obj = JSON.parse(raw); } catch { obj = null; }
    if (obj && obj.address) return String(obj.address); // stored address (public)
    // else it's a bare privkey hex — derive address via ethers if available
    try {
      const ereq = createRequire('/Users/macbook/code/rexfun/services/api/package.json');
      const { Wallet } = ereq('ethers');
      const pk = obj?.privateKey || raw.replace(/^"|"$/g, '');
      return new Wallet(pk).address;
    } catch { return 'NEED_ETHERS_OR_ADDRESS_FIELD'; }
  } catch (e) { return `ERR:${e.message}`; }
}

const out = { rpc: { sol: SOL_RPC, arb: ARB_RPC }, rexMint: REX_MINT || '<unset>', wallets: {}, mint: {} };
const c = new Connection(SOL_RPC, 'confirmed');

for (const [label, file] of [['sol_ops', 'sol_ops.json'], ['rex_vault', 'rex_vault.json']]) {
  const pub = solPubFromFile(file);
  let sol = null;
  try { if (pub && !pub.startsWith('ERR') && pub.length >= 32) sol = (await c.getBalance(new PublicKey(pub))) / 1e9; } catch (e) { sol = `bal-err:${e.message}`; }
  out.wallets[label] = { pubkey: pub, mainnetSOL: sol };
}
for (const [label, file] of [['arb_ops', 'arb_ops.json'], ['hl_agent', 'hl_agent.json']]) {
  out.wallets[label] = { evmAddress: evmAddrFromFile(file) };
}
// Arbitrum ETH balance for arb_ops (gas)
try {
  const addr = out.wallets.arb_ops.evmAddress;
  if (addr && addr.startsWith('0x')) {
    const r = await fetch(ARB_RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [addr, 'latest'] }) });
    const j = await r.json();
    out.wallets.arb_ops.arbitrumETH = j.result ? Number(BigInt(j.result)) / 1e18 : `err:${JSON.stringify(j.error)}`;
  }
} catch (e) { out.wallets.arb_ops.arbitrumETH = `err:${e.message}`; }

// REX mint facts on mainnet
try {
  if (REX_MINT) {
    const info = await c.getParsedAccountInfo(new PublicKey(REX_MINT));
    const d = info.value?.data?.parsed?.info;
    out.mint = info.value
      ? { existsOnMainnet: true, owner: info.value.owner?.toBase58?.() ?? info.value.owner, decimals: d?.decimals, supply: d?.supply, mintAuthority: d?.mintAuthority }
      : { existsOnMainnet: false };
  }
} catch (e) { out.mint = { error: e.message }; }

console.log(JSON.stringify(out, null, 2));

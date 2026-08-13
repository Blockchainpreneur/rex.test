// PRD-MAINNET §0/§1.3 — REX/SOL PumpSwap pool reserve reader.
// The 0.5%-per-tranche hard rule needs the CURRENT reserve before every
// tranche. Reserves are the pool's two vault token accounts; we read those
// directly (jsonParsed) instead of decoding the AMM account layout — robust
// to program-side layout changes, and verified live against the real pool.
//
// Verified live 2026-08-05: pool 8XzxTT… holds WSOL under the classic token
// program and REX (CmQJ…pump) under TOKEN-2022 — discovery queries BOTH.
import { SOL_MINT } from './watcher.js';
import { REX_MINT_MAINNET } from './types.js';

export const TOKEN_PROGRAM_CLASSIC = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_PROGRAM_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** JSON-RPC seam (tests inject canned payloads). */
export type RpcJson = (method: string, params: unknown[]) => Promise<unknown>;

export const httpRpcJson =
  (rpcUrl: string): RpcJson =>
  async (method, params) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`rpc: HTTP ${res.status} ${method}`);
    const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error) throw new Error(`rpc ${method}: ${j.error.message ?? 'error'}`);
    return j.result;
  };

interface ParsedTokenAccount {
  pubkey: string;
  account: {
    data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } };
  };
}

export interface PoolVaults {
  solVault: string;
  rexVault: string;
}

/** One-time discovery of the pool's vault accounts (cached by the caller). */
export async function discoverPoolVaults(
  rpc: RpcJson,
  poolAddress: string,
  rexMint: string = REX_MINT_MAINNET,
): Promise<PoolVaults> {
  const accounts: ParsedTokenAccount[] = [];
  for (const program of [TOKEN_PROGRAM_CLASSIC, TOKEN_PROGRAM_2022]) {
    const res = (await rpc('getTokenAccountsByOwner', [
      poolAddress,
      { programId: program },
      { encoding: 'jsonParsed' },
    ])) as { value: ParsedTokenAccount[] };
    accounts.push(...(res.value ?? []));
  }
  const sol = accounts.find((a) => a.account.data.parsed.info.mint === SOL_MINT);
  const rex = accounts.find((a) => a.account.data.parsed.info.mint === rexMint);
  if (!sol || !rex) {
    throw new Error(
      `pumpswap: pool ${poolAddress} vaults not found (sol=${!!sol} rex=${!!rex})`,
    );
  }
  return { solVault: sol.pubkey, rexVault: rex.pubkey };
}

export interface PoolReserves {
  solLamports: bigint;
  rexUnits: bigint;
}

/** Fresh reserves — called before EVERY tranche (§1.3). */
export async function readPoolReserves(rpc: RpcJson, vaults: PoolVaults): Promise<PoolReserves> {
  const res = (await rpc('getMultipleAccounts', [
    [vaults.solVault, vaults.rexVault],
    { encoding: 'jsonParsed' },
  ])) as {
    value: Array<null | {
      data: { parsed: { info: { tokenAmount: { amount: string } } } };
    }>;
  };
  const [sol, rex] = res.value;
  if (!sol || !rex) throw new Error('pumpswap: vault account missing');
  const solLamports = BigInt(sol.data.parsed.info.tokenAmount.amount);
  const rexUnits = BigInt(rex.data.parsed.info.tokenAmount.amount);
  if (solLamports <= 0n || rexUnits <= 0n) throw new Error('pumpswap: empty reserves');
  return { solLamports, rexUnits };
}

/** USD value of the SOL side — the §1.3 "reserva por lado" the tranche cap
 *  is computed against. */
export function reserveUsdSolSide(r: PoolReserves, solUsd: number): number {
  if (!(solUsd > 0)) throw new Error('reserveUsd: bad SOL price');
  return (Number(r.solLamports) / 1e9) * solUsd;
}

/** Pool spot price in USD per REX (display / sanity checks — fills always
 *  price via the executed swap, and marks via TWAP oracles). */
export function spotUsdPerRex(r: PoolReserves, solUsd: number, rexBase: bigint): number {
  const solPerRex = Number(r.solLamports) / 1e9 / (Number(r.rexUnits) / Number(rexBase));
  return solPerRex * solUsd;
}

// PRD-MAINNET §1.1 — deposit intake watcher.
// Polls each user's HD deposit address at FINALIZED commitment (a
// confirmed-only credit can vanish in a reorg after shares were emitted),
// extracts SOL / USDC-SPL credits from the parsed tx, and registers them
// idempotently (tracker in memory + fund.db row in the same tick).
//
// Cursor discipline: per-address `until` cursor persisted in fund_kv. Unlike
// the engine's leader pollers, a MISSING cursor processes the full history —
// deposit addresses are platform-born, every inbound tx is potentially a
// user's money, and tx_signature dedup (memory + PRIMARY KEY) makes replay
// harmless.
import {
  Connection,
  PublicKey,
  type ParsedTransactionWithMeta,
} from '@solana/web3.js';
import { USDC_SOL_MINT } from './types.js';
import type { DepositRow, DepositTracker } from './deposits.js';
import type { FundStore } from './store.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';

export interface DepositCreditRaw {
  mint: string; // SOL_MINT or the USDC mint
  amountRaw: bigint; // lamports / USDC base units
}

/** Pure extraction — every positive credit to `depositAddress` in one tx.
 *  SOL via pre/post lamport balances; USDC via pre/post token balances with
 *  owner == depositAddress. Fee-payer self-transfers can't inflate: the
 *  balance DELTA already nets fees paid by the address itself. */
export function extractCredits(
  tx: Pick<ParsedTransactionWithMeta, 'meta' | 'transaction'>,
  depositAddress: string,
  usdcMint: string = USDC_SOL_MINT,
): DepositCreditRaw[] {
  const meta = tx.meta;
  if (!meta || meta.err) return [];
  const credits: DepositCreditRaw[] = [];

  const keys = tx.transaction.message.accountKeys;
  const idx = keys.findIndex((k) => k.pubkey.toBase58() === depositAddress);
  if (idx >= 0) {
    const delta = BigInt(meta.postBalances[idx] ?? 0) - BigInt(meta.preBalances[idx] ?? 0);
    if (delta > 0n) credits.push({ mint: SOL_MINT, amountRaw: delta });
  }

  const post = meta.postTokenBalances ?? [];
  const pre = meta.preTokenBalances ?? [];
  for (const p of post) {
    if (p.owner !== depositAddress || p.mint !== usdcMint) continue;
    const before = pre.find((q) => q.accountIndex === p.accountIndex);
    const delta =
      BigInt(p.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? '0');
    if (delta > 0n) credits.push({ mint: usdcMint, amountRaw: delta });
  }
  return credits;
}

/** The tx's fee payer (first signer) — the §7.7 funding-source signal. */
export function senderOf(
  tx: Pick<ParsedTransactionWithMeta, 'transaction'>,
): string | undefined {
  const signer = tx.transaction.message.accountKeys.find((k) => k.signer);
  return signer?.pubkey.toBase58();
}

/** Chain access seam — the live impl wraps web3.js; tests inject fixtures. */
export interface ChainReader {
  signaturesFor(
    address: string,
    opts: { until?: string; before?: string },
  ): Promise<Array<{ signature: string; err: unknown; slot: number; blockTime: number | null }>>;
  parsedTx(signature: string): Promise<ParsedTransactionWithMeta | null>;
}

export const SIG_PAGE = 50;

export class Web3ChainReader implements ChainReader {
  constructor(private readonly conn: Connection) {}

  async signaturesFor(address: string, opts: { until?: string; before?: string }) {
    const sigs = await this.conn.getSignaturesForAddress(
      new PublicKey(address),
      { until: opts.until, before: opts.before, limit: SIG_PAGE },
      'finalized',
    );
    return sigs.map((s) => ({
      signature: s.signature,
      err: s.err,
      slot: s.slot,
      blockTime: s.blockTime ?? null,
    }));
  }

  async parsedTx(signature: string) {
    return this.conn.getParsedTransaction(signature, {
      commitment: 'finalized',
      maxSupportedTransactionVersion: 0,
    });
  }
}

export interface WatcherDeps {
  chain: ChainReader;
  store: FundStore;
  tracker: DepositTracker;
  usdcMint?: string;
  /** Internal wallets (rex-vault, sol-ops, …) whose transfers BACK to a deposit
   *  address are operator recoveries/refunds, NOT user deposits. A credit whose
   *  fee-payer is one of these — or the deposit address itself (a self-transfer,
   *  economically net-zero) — is skipped so internal moves never double-register
   *  as fundable deposits (which would over-credit against a bounded balance). */
  ignoreSenders?: Set<string>;
  /** Called once per NEWLY registered deposit row (never for replays). */
  onDeposit: (row: DepositRow) => void | Promise<void>;
}

const CURSOR_KEY = (address: string) => `dep_cursor:${address}`;

/** One poll pass over one user's deposit address. Returns newly registered
 *  rows. Ordering: oldest → newest so credits enter in chain order. */
export async function pollDepositAddress(
  deps: WatcherDeps,
  userId: string,
  address: string,
): Promise<DepositRow[]> {
  const { chain, store, tracker } = deps;
  let until = store.kv(CURSOR_KEY(address));

  // Page BACKWARD (before-cursor) until the whole gap since `until` is
  // collected. Without this, a burst of >SIG_PAGE txs between polls (trivially
  // forced by dusting a public deposit address) would bury a real deposit
  // below the newest-50 window and it would never be credited.
  const sigs: Array<{ signature: string; err: unknown; slot: number; blockTime: number | null }> = [];
  let before: string | undefined;

  // Pruning guard (dual-RPC): the read RPC evicts old signatures, so a `until`
  // cursor on an address idle longer than the RPC's retention gets PRUNED. A
  // pruned anchor makes getSignaturesForAddress({until}) either THROW ("Transaction
  // not found", code -32020 — publicnode) or return EMPTY — either way the watcher
  // would go BLIND to new deposits (a user funds a long-idle address and it never
  // credits; the throw is also swallowed by the poll's catch). Handle BOTH: on a
  // throw or an empty page with a set cursor, rescan the newest page WITHOUT
  // `until`. tx_signature dedup makes the extra scan harmless and re-anchoring to
  // a fresh sig self-heals the pruning next pass.
  let batch: typeof sigs;
  try {
    batch = await chain.signaturesFor(address, { until });
  } catch (e) {
    if (!until) throw e; // no anchor → a genuine RPC failure, let the poll retry
    until = undefined; // pruned anchor rejected → fall back to a full dedup-safe scan
    batch = await chain.signaturesFor(address, {});
  }
  if (until && batch.length === 0) {
    const newest = await chain.signaturesFor(address, {});
    if (newest.length === 0 || newest[0]!.signature === until) return [];
    until = undefined;
    batch = newest;
  }

  for (let page = 0; page < 200 && batch.length > 0; page++) {
    sigs.push(...batch);
    if (batch.length < SIG_PAGE) break;
    before = batch[batch.length - 1]!.signature;
    batch = await chain.signaturesFor(address, { until, before });
  }
  if (sigs.length === 0) return [];

  const fresh: DepositRow[] = [];
  let allServed = true;
  for (const s of [...sigs].reverse()) {
    if (s.err) continue;
    const tx = await chain.parsedTx(s.signature);
    if (!tx) {
      // RPC hasn't served this finalized tx yet. Do NOT advance the cursor
      // past it — that would skip a user's money forever; the sig dedup makes
      // re-processing its neighbours next pass harmless.
      allServed = false;
      continue;
    }
    // Skip internal moves (operator wallet → this address, or a self-transfer):
    // they are recoveries/refunds, never user money, and must not register as
    // fundable deposits. Cursor still advances past them (allServed unaffected).
    const sender = senderOf(tx);
    if (sender === address || (sender && deps.ignoreSenders?.has(sender))) continue;
    const credits = extractCredits(tx, address, deps.usdcMint);
    credits.forEach((c, i) => {
      // A single tx can credit BOTH SOL and USDC. Give each credit a distinct
      // idempotency key so the second is never silently dropped (the tracker
      // dedups on txSignature). Primary credit keeps the raw sig.
      const key = i === 0 ? s.signature : `${s.signature}:${c.mint}`;
      const row = tracker.register({
        userId,
        mint: c.mint,
        amountRaw: c.amountRaw,
        txSignature: key,
        slot: s.slot,
        blockTimeMs: (s.blockTime ?? Math.floor(Date.now() / 1000)) * 1000,
      });
      if (!row) return; // seen before (restart replay) — never credit twice
      store.insertDeposit(row, senderOf(tx));
      fresh.push(row);
    });
  }
  // Advance the cursor ONLY when every tx in the window was processed &
  // persisted; a partially-served window keeps the old cursor and retries.
  if (allServed) store.setKv(CURSOR_KEY(address), sigs[0]!.signature);

  for (const row of fresh) await deps.onDeposit(row);
  return fresh;
}

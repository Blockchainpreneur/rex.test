// WS-free transaction confirmation for the money path.
//
// conn.confirmTransaction() subscribes over WebSocket (signatureSubscribe).
// Public/keyless RPCs (publicnode, the official cluster endpoint, many mirrors)
// don't serve that WS — so a perfectly valid tx throws on confirm and the money
// leg parks to ALERT even though the transfer/swap was fine. Polling
// getSignatureStatuses over plain HTTP works on ANY RPC and is the robust choice
// for an operator that must run against whatever RPC is configured.
import type { Connection } from '@solana/web3.js';

export async function confirmSig(
  conn: Connection,
  sig: string,
  lastValidBlockHeight: number,
  label = 'tx',
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const pollMs = opts.pollMs ?? 2000;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const start = Date.now();
  for (;;) {
    const { value } = await conn.getSignatureStatuses([sig], { searchTransactionHistory: true });
    const st = value[0];
    if (st) {
      if (st.err) throw new Error(`${label} ${sig} failed: ${JSON.stringify(st.err)}`);
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return;
    } else {
      // Not seen yet. If the blockhash window has passed and the tx is still
      // unknown, it never landed (dropped/not propagated) — fail fast so the
      // caller can park rather than block for the full timeout.
      const h = await conn.getBlockHeight('confirmed').catch(() => 0);
      if (h > lastValidBlockHeight) {
        throw new Error(`${label} ${sig} expired (blockhash passed, tx never landed)`);
      }
    }
    if (Date.now() - start > timeoutMs) throw new Error(`${label} ${sig} confirm timeout`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

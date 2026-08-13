// confirmSig — WS-free money-path confirmation. The operator runs against
// keyless RPCs that don't serve signatureSubscribe; polling getSignatureStatuses
// over HTTP is the robust path. These tests pin its three outcomes.
import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { confirmSig } from '../src/fund/confirm.js';

/** Minimal Connection stub: yields queued statuses in order (last one sticks),
 *  and a fixed block height for the expiry check. */
function stubConn(
  statuses: Array<{ confirmationStatus?: string; err?: unknown } | null>,
  blockHeight = 0,
): Connection {
  let i = 0;
  return {
    async getSignatureStatuses() {
      const st = statuses[Math.min(i, statuses.length - 1)];
      i += 1;
      return { value: [st ?? null] } as never;
    },
    async getBlockHeight() {
      return blockHeight;
    },
  } as unknown as Connection;
}

describe('confirmSig', () => {
  it('resolves once the tx is confirmed (after an initial not-seen poll)', async () => {
    const conn = stubConn([null, { confirmationStatus: 'confirmed', err: null }]);
    await expect(confirmSig(conn, 'sig', 1_000_000, 'test', { pollMs: 1 })).resolves.toBeUndefined();
  });

  it('resolves on finalized too', async () => {
    const conn = stubConn([{ confirmationStatus: 'finalized', err: null }]);
    await expect(confirmSig(conn, 'sig', 1_000_000, 'test', { pollMs: 1 })).resolves.toBeUndefined();
  });

  it('throws when the tx landed but failed on-chain (st.err)', async () => {
    const conn = stubConn([{ confirmationStatus: 'confirmed', err: { InstructionError: [0, { Custom: 1 }] } }]);
    await expect(confirmSig(conn, 'sig', 1_000_000, 'test', { pollMs: 1 })).rejects.toThrow(/failed/);
  });

  it('fails fast as expired when the blockhash window passed and the tx is unseen', async () => {
    // status always null + current height already past lastValidBlockHeight
    const conn = stubConn([null], 2_000);
    await expect(confirmSig(conn, 'sig', 1_000, 'test', { pollMs: 1 })).rejects.toThrow(/expired/);
  });
});

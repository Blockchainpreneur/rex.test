'use client';

// Withdraw sheet — PRD §2.4/§6. Beyond free SOL the server composes
// `owner_swap_rex_to_sol` + `withdraw` in ONE transaction, one signature
// (kind `withdraw_with_unwind`) — full exit always possible.

import { useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { VaultPublic } from '@rexfun/shared';
import { fmtSol, lamportsToSol } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import Sheet from './Sheet';

const MIN_RESERVE_SOL = 0.05;

export default function WithdrawSheet({
  open,
  onClose,
  owner,
  vault,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  owner: string;
  vault: VaultPublic;
  onDone: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [raw, setRaw] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const totalSol = lamportsToSol(vault.totalBalanceLamports);
  const maxSol = Math.max(0, totalSol - MIN_RESERVE_SOL);
  const amount = Number.parseFloat(raw) || 0;
  const needsUnwind = amount > vault.freeSol + 1e-9;
  const valid = amount > 0 && amount <= maxSol + 1e-9;

  const withdraw = async () => {
    if (busy || !valid || !wallet.signTransaction) return;
    setBusy(true);
    setError(null);
    try {
      await prepareSignSend(
        connection,
        wallet as never,
        needsUnwind ? 'withdraw_with_unwind' : 'withdraw',
        owner,
        { lamports: Math.round(amount * 1e9) },
      );
      setRaw('');
      onDone();
    } catch {
      setError('Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Withdraw">
      <div className="flex flex-col gap-4 pb-2">
        <label className="card flex flex-col gap-2">
          <span className="t-label">Amount (SOL)</span>
          <div className="flex items-center gap-2">
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step={0.05}
              value={raw}
              placeholder="0.00"
              className="t-balance w-full bg-transparent outline-none"
              style={{ fontSize: 28 }}
              data-testid="withdraw-amount"
              onChange={(e) => setRaw(e.target.value)}
            />
            <button
              type="button"
              className="chip"
              // floor to 3dp — toFixed ROUNDS and can exceed maxSol, bricking Max
              onClick={() => setRaw((Math.floor(maxSol * 1000) / 1000).toFixed(3))}
            >
              Max
            </button>
          </div>
        </label>

        <div className="flex items-center justify-between">
          <span className="t-label">Free SOL</span>
          <span className="t-metric">{fmtSol(vault.freeSol)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-label">Available (after reserve)</span>
          <span className="t-metric">{fmtSol(maxSol)}</span>
        </div>

        {needsUnwind && valid && (
          <p className="t-label" data-testid="unwind-note">
            Includes $REX unwind — one signature
          </p>
        )}
        {amount > maxSol + 1e-9 && (
          <p className="t-label pnl-neg">Maximum withdrawal is {fmtSol(maxSol)}</p>
        )}
        {error && <p className="t-label pnl-neg">{error}</p>}

        <button
          type="button"
          className="btn"
          disabled={busy || !valid || !wallet.signTransaction}
          data-testid="withdraw-submit"
          onClick={() => void withdraw()}
        >
          Withdraw
        </button>
      </div>
    </Sheet>
  );
}

'use client';

// Deposit sheet — chips 1/5/10/Max, one signature (incl. init_vault on first
// deposit — kind `deposit_init`, server composes). §6.6 REX line verbatim:
// §2.4b split line (REX_SPLIT_LINE verbatim) — no further in-app explanation.

import { useEffect, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { REX_SPLIT_LINE } from '@rexfun/shared';
import { fmtSol } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import Sheet from './Sheet';

const FEE_BUFFER_SOL = 0.01; // keep dust for the tx fee on Max

export function DepositBody({
  owner,
  onDone,
}: {
  owner: string;
  onDone: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [walletSol, setWalletSol] = useState<number | null>(null);
  const [amount, setAmount] = useState<number | null>(null);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (!wallet.publicKey) return;
    const load = () => {
      connection
        .getBalance(wallet.publicKey!)
        .then((l) => {
          if (alive) setWalletSol(l / 1e9);
        })
        .catch(() => undefined);
    };
    load();
    // keep polling while the sheet is open: a wallet funded AFTER the sheet
    // mounted must unblock without the user having to close and reopen
    const id = setInterval(load, 5_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [connection, wallet.publicKey]);

  const maxSol = walletSol != null ? Math.max(0, walletSol - FEE_BUFFER_SOL) : null;
  // Small-wallet friendly (no minimums — user directive 2026-08-03): tiny
  // chips plus a free-form amount field so any balance can fund.
  const chips: { label: string; value: number | null }[] = [
    { label: '0.1', value: 0.1 },
    { label: '0.5', value: 0.5 },
    { label: '1', value: 1 },
    { label: 'Max', value: maxSol },
  ];

  // A known POSITIVE balance caps the submit; unknown balance (RPC hiccup)
  // AND an exact 0 stay permissive — a stale/failed read must never dead-end
  // the flow. Preflight simulation is the final validator either way.
  const zeroBalance = walletSol === 0;
  const overMax =
    amount != null && maxSol != null && walletSol != null && walletSol > 0 && amount > maxSol + 1e-9;

  const deposit = async () => {
    if (busy || !amount || amount <= 0 || overMax || !wallet.signTransaction) return;
    setBusy(true);
    setError(null);
    try {
      await prepareSignSend(connection, wallet as never, 'deposit_init', owner, {
        lamports: Math.round(amount * 1e9),
      });
      onDone();
    } catch (e) {
      // surface the REAL reason (rejected signature, RPC refusal, timeout) —
      // a generic line hides the one fact the user needs to self-serve
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setError(msg ? `Transaction failed — ${msg}` : 'Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 pb-2">
      <div className="flex justify-between gap-2">
        {chips.map((c) => (
          <button
            key={c.label}
            type="button"
            className="chip flex-1"
            aria-pressed={amount != null && c.value != null && Math.abs(amount - c.value) < 1e-9}
            disabled={c.value == null || c.value <= 0}
            data-testid={`deposit-chip-${c.label.toLowerCase()}`}
            onClick={() => {
              setCustom('');
              setAmount(c.value);
            }}
          >
            {c.label}
          </button>
        ))}
      </div>
      <input
        type="text"
        inputMode="decimal"
        className="chip w-full text-center"
        placeholder="Custom amount (SOL)"
        value={custom}
        data-testid="deposit-custom"
        onChange={(e) => {
          const v = e.target.value.replace(',', '.');
          if (!/^\d*\.?\d*$/.test(v)) return;
          setCustom(v);
          const n = Number.parseFloat(v);
          setAmount(Number.isFinite(n) && n > 0 ? n : null);
        }}
      />
      {amount != null && <p className="t-metric text-center">{fmtSol(amount)}</p>}
      {walletSol != null && <p className="t-label text-center">Wallet: {fmtSol(walletSol)}</p>}
      {overMax && (
        <p className="t-label pnl-neg text-center" data-testid="deposit-over-max">
          Not enough SOL — max {fmtSol(Math.max(0, maxSol ?? 0))}
        </p>
      )}
      {zeroBalance && (
        <p className="t-label text-center" data-testid="deposit-zero-balance">
          This wallet has no SOL on Devnet yet — it refreshes here automatically once funded
        </p>
      )}
      {/* §2.4b line — the only in-app split explanation */}
      <p className="t-label text-center" data-testid="rex-line">
        {REX_SPLIT_LINE}
      </p>
      {error && <p className="t-label pnl-neg text-center">{error}</p>}
      <button
        type="button"
        className="btn"
        disabled={busy || !amount || amount <= 0 || overMax || !wallet.signTransaction}
        data-testid="deposit-submit"
        onClick={() => void deposit()}
      >
        Deposit
      </button>
    </div>
  );
}

export default function DepositSheet({
  open,
  onClose,
  owner,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  owner: string;
  onDone: () => void;
}) {
  return (
    <Sheet open={open} onClose={onClose} title="Deposit">
      <DepositBody owner={owner} onDone={onDone} />
    </Sheet>
  );
}

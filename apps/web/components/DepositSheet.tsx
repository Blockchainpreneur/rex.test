'use client';

// Deposit sheet — chips 0.1/0.5/1/Max, one signature.
// · Devnet (non-custodial): program `deposit_init` (server composes the tx).
// · FUND_MODE (custodial mainnet): a plain SOL transfer from the CONNECTED
//   wallet → the user's per-user HD deposit address, signed & sent by Phantom
//   in-app. No manual address copying — connect, pick an amount, approve.
//   (A collapsible "send manually" fallback keeps the raw address available.)

import { useEffect, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { REX_SPLIT_LINE } from '@rexfun/shared';
import { fmtSol, shortAddr } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import { FUND_MODE, IS_MAINNET, getFundAddress } from '@/lib/api';
import Sheet from './Sheet';

const FEE_BUFFER_SOL = 0.01; // keep dust for the tx fee on Max

export function DepositBody({
  owner,
  onDone,
  custodial = false,
}: {
  owner: string;
  onDone: () => void;
  custodial?: boolean;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [walletSol, setWalletSol] = useState<number | null>(null);
  const [amount, setAmount] = useState<number | null>(null);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [okSig, setOkSig] = useState<string | null>(null);
  // custodial HD deposit address (destination of the signed transfer)
  const [custodialAddr, setCustodialAddr] = useState<string | null>(null);
  // server-enforced minimum (SOL) — below it the deposit parks server-side, so
  // the button must refuse to sign the transfer at all
  const [minSol, setMinSol] = useState<number | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!custodial) return;
    let alive = true;
    getFundAddress(owner)
      .then((a) => {
        if (!alive) return;
        setCustodialAddr(a.depositAddress);
        if (typeof a.minDepositSol === 'number' && a.minDepositSol > 0) setMinSol(a.minDepositSol);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [custodial, owner]);

  useEffect(() => {
    let alive = true;
    if (!wallet.publicKey) return;
    const load = () => {
      connection
        .getBalance(wallet.publicKey!)
        .then((l) => alive && setWalletSol(l / 1e9))
        .catch(() => undefined);
    };
    load();
    const id = setInterval(load, 5_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [connection, wallet.publicKey]);

  const maxSol = walletSol != null ? Math.max(0, walletSol - FEE_BUFFER_SOL) : null;
  const chips: { label: string; value: number | null }[] = [
    { label: '0.1', value: 0.1 },
    { label: '0.5', value: 0.5 },
    { label: '1', value: 1 },
    { label: 'Max', value: maxSol },
  ];

  const zeroBalance = walletSol === 0;
  const overMax =
    amount != null && maxSol != null && walletSol != null && walletSol > 0 && amount > maxSol + 1e-9;
  // Below the server minimum the transfer would land but park unprocessed —
  // refuse to sign it instead of promising "credited automatically".
  const belowMin = custodial && amount != null && minSol != null && amount < minSol - 1e-9;

  // custodial needs sendTransaction + the destination address; program flow needs signTransaction
  const walletReady = custodial ? !!wallet.sendTransaction && !!custodialAddr : !!wallet.signTransaction;

  const deposit = async () => {
    if (busy || !amount || amount <= 0 || overMax || belowMin || !walletReady) return;
    setBusy(true);
    setError(null);
    setOkSig(null);
    try {
      const lamports = Math.round(amount * 1e9);
      if (custodial) {
        // Signed SOL transfer: connected wallet → HD deposit address. Phantom
        // shows the approval; on approval the SOL lands at the custodial
        // address and the fund watcher credits it (once armed).
        const from = wallet.publicKey!;
        const to = new PublicKey(custodialAddr!);
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('finalized');
        const tx = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight }).add(
          SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports }),
        );
        const sig = await wallet.sendTransaction(tx, connection);
        // We hold a signature → Phantom already broadcast the transfer. Show
        // success NOW and let the fund watcher credit it on-chain. A public
        // RPC's confirmTransaction frequently times out even when the tx
        // succeeds (the "failed but it charged me seconds later" bug), so we
        // must NEVER surface a confirm timeout as a failure once we have a sig.
        setOkSig(sig);
        onDone();
        void connection
          .confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed')
          .catch(() => undefined);
      } else {
        await prepareSignSend(connection, wallet as never, 'deposit_init', owner, { lamports });
        onDone();
      }
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setError(msg ? `Transaction failed — ${msg}` : 'Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (okSig) {
    return (
      <div className="flex flex-col gap-3 pb-2 text-center" data-testid="deposit-success">
        <p className="t-metric">Deposit sent ✓</p>
        <p className="t-label">
          {fmtSol(amount ?? 0)} on its way — credited automatically. It settles into $REX shortly.
        </p>
        <p className="t-label" style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}>
          {shortAddr(okSig)}
        </p>
      </div>
    );
  }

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
      {belowMin && (
        <p className="t-label pnl-neg text-center" data-testid="deposit-below-min">
          Minimum deposit is {fmtSol(minSol ?? 0)}
        </p>
      )}
      {custodial && minSol != null && !belowMin && (
        <p className="t-label text-center" data-testid="deposit-min-hint" style={{ opacity: 0.7 }}>
          Min {fmtSol(minSol)}
        </p>
      )}
      {zeroBalance && (
        <p className="t-label text-center" data-testid="deposit-zero-balance">
          This wallet has no SOL{IS_MAINNET ? '' : ' on Devnet'} yet — it refreshes automatically once funded
        </p>
      )}
      <p className="t-label text-center" data-testid="rex-line">
        {REX_SPLIT_LINE}
      </p>
      {error && <p className="t-label pnl-neg text-center">{error}</p>}
      <button
        type="button"
        className="btn"
        disabled={busy || !amount || amount <= 0 || overMax || belowMin || !walletReady}
        data-testid="deposit-submit"
        onClick={() => void deposit()}
      >
        {busy ? 'Confirm in your wallet…' : custodial ? 'Deposit with Phantom' : 'Deposit'}
      </button>

      {custodial && (
        <div className="flex flex-col items-center gap-1">
          <button
            type="button"
            className="t-label"
            style={{ background: 'none', border: 0, opacity: 0.7, cursor: 'pointer' }}
            onClick={() => setShowManual((s) => !s)}
            data-testid="deposit-manual-toggle"
          >
            {showManual ? 'Hide manual address' : 'Or send manually'}
          </button>
          {showManual && (
            <button
              type="button"
              className="chip w-full text-center"
              data-testid="custodial-deposit-address"
              disabled={!custodialAddr}
              onClick={async () => {
                if (!custodialAddr) return;
                await navigator.clipboard.writeText(custodialAddr).catch(() => undefined);
                setCopied(true);
                setTimeout(() => setCopied(false), 1400);
              }}
              style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}
            >
              {custodialAddr ? shortAddr(custodialAddr) : 'Loading…'} {copied ? '✓ copied' : '⧉'}
            </button>
          )}
        </div>
      )}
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
      <DepositBody owner={owner} onDone={onDone} custodial={FUND_MODE} />
    </Sheet>
  );
}

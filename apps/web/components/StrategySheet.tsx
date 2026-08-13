'use client';

// Strategy sheet — PRD §6.2. Allocation stepper, aggregate deployed/free (A9 —
// aggregate lamports only, never mint-level), realized PnL, fidelity + median
// match ms (fidelity "—" until the API exposes it — coordinator resolution #2),
// loss credit, last 10 completed strategy trades, §1.4 fee line verbatim,
// unsubscribe with loss-credit forfeit disclosure, capacity bar ≥90%.

import { useMemo, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { StrategyPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { FEE_DISCLOSURE } from '@rexfun/shared';
import {
  fmtClock,
  fmtPct,
  fmtSol,
  lamportsToSol,
  median,
  tradePnlSol,
} from '@/lib/format';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { connectWallet } from '@/lib/connectWallet';
import { prepareSignSend } from '@/lib/tx';
import Sheet from './Sheet';
import { AreaChart } from './ui';

// No funding minimum (user directive 2026-08-04): tiny testers allocate freely.
const MIN_ALLOC_SOL = 0.001;
const DEFAULT_ALLOC_SOL = 0.25; // stepper starting point for normal wallets
const STEP_SOL = 0.25;

export default function StrategySheet({
  open,
  onClose,
  owner,
  strategy,
  vault,
  trades,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  owner: string;
  strategy: StrategyPublic;
  vault: VaultPublic;
  trades: TradePublic[];
  onChanged: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { setVisible: openWalletModal } = useWalletModal();
  const guest = owner === '';
  const spark30 = strategy.spark30?.length ? strategy.spark30 : strategy.spark;
  const pnl30 = spark30.length ? spark30[spark30.length - 1] - spark30[0] : 0;

  const sidKey = String(strategy.id);
  const allocSol = lamportsToSol(vault.allocBySid[sidKey] ?? 0);
  const deployedSol = lamportsToSol(vault.deployedBySid[sidKey] ?? 0);
  const lossCarrySol = lamportsToSol(vault.lossCarryBySid[sidKey] ?? 0);
  const subscribed = allocSol > 0;
  const maxAllocSol = vault.freeSol + allocSol;

  const [amount, setAmount] = useState(() =>
    subscribed ? allocSol : Math.max(MIN_ALLOC_SOL, Math.min(DEFAULT_ALLOC_SOL, maxAllocSol)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const myTrades = useMemo(
    () => trades.filter((t) => t.strategyName === strategy.name),
    [trades, strategy.name],
  );
  const myPnlSol = useMemo(() => myTrades.reduce((acc, t) => acc + tradePnlSol(t), 0), [myTrades]);
  const medianMs = useMemo(() => median(myTrades.map((t) => t.matchedMs)), [myTrades]);

  const step = (dir: 1 | -1) => {
    setAmount((a) => {
      const next = Math.round((a + dir * STEP_SOL) * 100) / 100;
      return Math.min(maxAllocSol, Math.max(MIN_ALLOC_SOL, next));
    });
  };

  const submit = async (kind: 'subscribe' | 'set_allocation' | 'unsubscribe') => {
    if (busy || !wallet.signTransaction) return;
    setBusy(true);
    setError(null);
    try {
      const params: Record<string, unknown> = { sid: strategy.id };
      // API contract: subscribe/set_allocation take `allocation` (base units)
      if (kind !== 'unsubscribe') params.allocation = Math.round(amount * 1e9);
      await prepareSignSend(connection, wallet as never, kind, owner, params);
      onChanged();
      onClose();
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setError(msg ? `Transaction failed — ${msg}` : 'Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const capacityPct =
    strategy.capacityPct <= 1 ? strategy.capacityPct * 100 : strategy.capacityPct;
  const canSubmit =
    amount >= MIN_ALLOC_SOL && amount <= maxAllocSol + 1e-9 && !busy && wallet.signTransaction;
  const increaseNote = subscribed && amount > allocSol;
  // Funded-zero dead-end: without free SOL the stepper can never reach the
  // minimum — say why instead of a forever-disabled button.
  const needsFunds = !guest && maxAllocSol < MIN_ALLOC_SOL;

  return (
    <Sheet open={open} onClose={onClose} title={strategy.name}>
      <div className="flex flex-col gap-4 pb-2">
        {/* 30-day realized performance */}
        <div className="card flex flex-col gap-2" style={{ padding: 14 }}>
          <div className="flex items-center justify-between">
            <span className="stat-label">Performance · 30D</span>
            <span className={`t-metric ${pnl30 >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
              {`${pnl30 >= 0 ? '+' : ''}${pnl30.toFixed(3)} SOL`}
            </span>
          </div>
          <AreaChart data={spark30} width={358} height={88} up={pnl30 >= 0} />
        </div>

        {/* allocation stepper */}
        <div className="card flex flex-col gap-3">
          <span className="t-label">Allocation</span>
          <div className="flex items-center justify-between">
            <button
              type="button"
              className="chip"
              aria-label="Decrease allocation"
              disabled={amount <= MIN_ALLOC_SOL}
              onClick={() => step(-1)}
            >
              −
            </button>
            <span className="t-balance" style={{ fontSize: 28 }} data-testid="alloc-amount">
              {fmtSol(amount)}
            </span>
            <button
              type="button"
              className="chip"
              aria-label="Increase allocation"
              disabled={amount >= maxAllocSol}
              onClick={() => step(1)}
            >
              +
            </button>
          </div>
          {increaseNote && (
            <p className="t-label">New funds join on the strategy&apos;s next entry</p>
          )}
        </div>

        {/* aggregates — A9: aggregate lamports only */}
        <div className="grid grid-cols-2 gap-3">
          <div className="card flex flex-col gap-0.5">
            <span className="t-label">Deployed</span>
            <span className="t-metric">{fmtSol(deployedSol)}</span>
          </div>
          <div className="card flex flex-col gap-0.5">
            <span className="t-label">Free</span>
            <span className="t-metric">{fmtSol(vault.freeSol)}</span>
          </div>
          <div className="card flex flex-col gap-0.5">
            <span className="t-label">Your realized PnL</span>
            <span className={`t-metric ${myPnlSol >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
              {fmtSol(myPnlSol, { sign: true })}
            </span>
          </div>
          <div className="card flex flex-col gap-0.5">
            <span className="t-label">Fidelity · match</span>
            <span className="t-metric">
              — · {medianMs != null ? `${Math.round(medianMs)} ms` : '—'}
            </span>
          </div>
        </div>

        {lossCarrySol > 0 && (
          <p className="t-label" data-testid="loss-credit">
            Loss credit: {fmtSol(lossCarrySol)} — profits up to this amount are fee-free
          </p>
        )}

        {/* capacity ≥90% (API serves a 0–1 fraction; normalize like winRate) */}
        {capacityPct >= 90 && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="t-label">Nearly full</span>
              <span className="t-label">{Math.min(100, Math.round(capacityPct))}%</span>
            </div>
            <div className="capacity-track">
              <div
                className="capacity-fill"
                style={{ width: `${Math.min(100, capacityPct)}%` }}
              />
            </div>
          </div>
        )}

        {/* last 10 completed strategy trades */}
        <div className="flex flex-col gap-2">
          <span className="t-label">Recent strategy trades</span>
          {strategy.lastTrades.length === 0 && (
            <p className="t-label">No completed trades yet</p>
          )}
          {strategy.lastTrades.slice(0, 10).map((t) => (
            <div key={t.id} className="flex items-center justify-between">
              <span className="t-metric">${t.symbol}</span>
              <span className="t-label">{fmtClock(t.exitTs)}</span>
              <span className={`t-metric ${t.pnlPct >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
                {fmtPct(t.pnlPct)}
              </span>
            </div>
          ))}
        </div>

        {/* §1.4 — verbatim, the only fee copy allowed */}
        <p className="t-label" data-testid="fee-line">
          {FEE_DISCLOSURE}
        </p>

        {error && <p className="t-label pnl-neg">{error}</p>}
        {needsFunds && (
          <p className="t-label" data-testid="needs-funds">
            Deposit SOL to start copying — your free balance is empty
          </p>
        )}

        {guest ? (
          <button type="button" className="btn" onClick={() => connectWallet(openWalletModal)}>
            Connect wallet to start copying
          </button>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={!canSubmit}
            data-testid="strategy-submit"
            onClick={() => void submit(subscribed ? 'set_allocation' : 'subscribe')}
          >
            {subscribed ? 'Update allocation' : 'Start copying'}
          </button>
        )}

        {subscribed && (
          <div className="flex flex-col gap-1">
            <button
              type="button"
              className="btn btn-danger-text"
              disabled={busy}
              data-testid="unsubscribe"
              onClick={() => void submit('unsubscribe')}
            >
              Unsubscribe
            </button>
            <p className="t-label text-center">
              Unsubscribing exits all positions automatically
              {lossCarrySol > 0 ? ` and forfeits your loss credit (${fmtSol(lossCarrySol)})` : ''}.
            </p>
          </div>
        )}
      </div>
    </Sheet>
  );
}

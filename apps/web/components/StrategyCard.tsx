'use client';

// Strategy card — PRD §6.2, reference grammar exact. Toggle top-right is the
// subscription; toggle-off shows the A5 copy and maps to `unsubscribe` (no
// softer pause exists in v1 — coordinator resolution #3).

import { useMemo, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { StrategyPublic, TradePublic } from '@rexfun/shared';
import { PAUSE_COPY } from '@rexfun/shared';
import { fmtPct, realizedSeries } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import { AreaChart, Toggle } from './ui';

export const RISK_LABELS = ['Low', 'Medium', 'High'] as const;
// §2.1 — rendered verbatim under "What do risk levels mean?"
export const RISK_DEFS = [
  'Low = target max DD ≤15% (30d), position ≤10% of strategy equity',
  'Medium = DD ≤35%, pos ≤25%',
  'High = uncapped DD, pos ≤50%',
] as const;

export default function StrategyCard({
  strategy,
  trades,
  subscribed,
  onOpen,
  onChanged,
}: {
  strategy: StrategyPublic;
  trades: TradePublic[];
  subscribed: boolean;
  onOpen: () => void;
  onChanged?: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offLocal, setOffLocal] = useState(false); // optimistic after unsubscribe
  const [showRisk, setShowRisk] = useState(false);

  const isOn = subscribed && !offLocal;
  const userSpark = useMemo(
    () => (isOn ? realizedSeries(trades, strategy.name) : undefined),
    [isOn, trades, strategy.name],
  );

  const winRate = strategy.winRate <= 1 ? strategy.winRate * 100 : strategy.winRate;
  const spark30 = strategy.spark30?.length ? strategy.spark30 : strategy.spark;
  const pnl30 = spark30.length ? spark30[spark30.length - 1] - spark30[0] : 0;

  const onToggle = (next: boolean) => {
    if (next && !isOn) {
      onOpen(); // subscribing = allocation flow in the sheet
      return;
    }
    if (!next && isOn) setConfirming(true);
  };

  const unsubscribe = async () => {
    const owner = wallet.publicKey?.toBase58();
    if (busy || !owner || !wallet.signTransaction) return;
    setBusy(true);
    try {
      await prepareSignSend(connection, wallet as never, 'unsubscribe', owner, {
        sid: strategy.id,
      });
      setOffLocal(true);
      setConfirming(false);
      onChanged?.();
    } catch {
      // wallet rejected or tx failed — subscription unchanged
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card flex flex-col gap-3" data-testid={`strategy-card-${strategy.id}`}>
      <div className="flex items-center justify-between gap-3">
        <button type="button" className="flex min-w-0 items-center gap-2 text-left" onClick={onOpen}>
          <span className="t-card truncate">{strategy.name}</span>
          <span className="pill">Spot</span>
        </button>
        <Toggle
          checked={isOn}
          onChange={onToggle}
          label={`Copy ${strategy.name}`}
          disabled={busy || (!isOn && !strategy.accepting)}
        />
      </div>

      {/* copy under toggle-off — A5, verbatim */}
      {confirming && (
        <div className="flex flex-col gap-2 rounded-xl p-3" style={{ background: 'var(--surface-2)' }}>
          <p className="t-label" data-testid="pause-copy">
            {PAUSE_COPY}
          </p>
          <p className="t-label">
            Stopping copies exits this strategy&apos;s positions automatically — no further
            signatures.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-ghost"
              style={{ padding: '10px 12px' }}
              onClick={() => setConfirming(false)}
            >
              Keep copying
            </button>
            <button
              type="button"
              className="btn btn-danger-text"
              style={{ padding: '10px 12px' }}
              disabled={busy}
              data-testid="confirm-unsubscribe"
              onClick={() => void unsubscribe()}
            >
              Stop copying
            </button>
          </div>
        </div>
      )}

      {/* 30-day realized performance curve + PnL figure */}
      <button type="button" className="text-left" onClick={onOpen} aria-label={`${strategy.name} details`}>
        <div className="mb-1 flex items-center justify-between">
          <span className="stat-label">Performance · 30D</span>
          <span className={`t-pill ${pnl30 >= 0 ? 'pnl-pos' : 'pnl-neg'}`} style={{ fontWeight: 600 }}>
            {`${pnl30 >= 0 ? '+' : ''}${pnl30.toFixed(3)} SOL`}
          </span>
        </div>
        <AreaChart
          data={spark30}
          userData={userSpark}
          width={326}
          height={72}
          up={pnl30 >= 0}
        />
      </button>

      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="t-label">ROI (7D)</span>
          <span className={`t-metric ${strategy.roi7d >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
            {fmtPct(strategy.roi7d)}
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="t-label">Win rate</span>
          <span className="t-metric">{winRate.toFixed(0)}%</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="t-label">Risk</span>
          <button
            type="button"
            className="t-metric text-left underline decoration-dotted underline-offset-4"
            onClick={() => setShowRisk((r) => !r)}
          >
            {RISK_LABELS[strategy.riskBand]}
          </button>
        </div>
      </div>

      {showRisk && (
        <div className="rounded-xl p-3" style={{ background: 'var(--surface-2)' }}>
          <p className="t-label mb-1">What do risk levels mean?</p>
          {RISK_DEFS.map((d) => (
            <p key={d} className="t-label">
              {d}
            </p>
          ))}
        </div>
      )}

      {strategy.capacityPct >= 90 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="t-label">Nearly full</span>
            <span className="t-label">{Math.min(100, Math.round(strategy.capacityPct))}%</span>
          </div>
          <div className="capacity-track">
            <div className="capacity-fill" style={{ width: `${Math.min(100, strategy.capacityPct)}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}

'use client';

// Strategy card — PRD §6.2, reference grammar exact. Toggle top-right is the
// subscription; toggle-off shows the A5 copy and maps to `unsubscribe` (no
// softer pause exists in v1 — coordinator resolution #3).
//
// Each strategy mirrors an HL leader from Home (strategy.leaderId): when the
// leader is joined in, the card carries the SAME identity as LeaderCard —
// icon + name + desc + the "How it operates" basis panel — and falls back to
// the leader's 30-day PnL curve while the strategy has no realized trades of
// its own. No leader match → renders exactly as before.

import { useMemo, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { LeaderPublic, StrategyPublic, TradePublic } from '@rexfun/shared';
import { PAUSE_COPY } from '@rexfun/shared';
import { fmtPct, realizedSeries } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import { basisFor } from './basis';
import { fmtUsdCompact } from './LeaderCard';
import { AreaChart, Icons, Toggle } from './ui';

export const RISK_LABELS = ['Low', 'Medium', 'High'] as const;
// §2.1 — rendered verbatim under "What do risk levels mean?"
export const RISK_DEFS = [
  'Low = target max DD ≤15% (30d), position ≤10% of strategy equity',
  'Medium = DD ≤35%, pos ≤25%',
  'High = uncapped DD, pos ≤50%',
] as const;

export default function StrategyCard({
  strategy,
  leader,
  trades,
  subscribed,
  onOpen,
  onChanged,
}: {
  strategy: StrategyPublic;
  leader?: LeaderPublic;
  trades: TradePublic[];
  subscribed: boolean;
  onOpen: () => void;
  onChanged?: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [confirming, setConfirming] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [offLocal, setOffLocal] = useState(false); // optimistic after unsubscribe
  const [showRisk, setShowRisk] = useState(false);
  const [basisOpen, setBasisOpen] = useState(false);

  const isOn = subscribed && !offLocal;
  const userSpark = useMemo(
    () => (isOn ? realizedSeries(trades, strategy.name) : undefined),
    [isOn, trades, strategy.name],
  );

  const winRate = strategy.winRate <= 1 ? strategy.winRate * 100 : strategy.winRate;
  // API serves capacity as a 0–1 fraction; normalize like winRate.
  const capacityPct =
    strategy.capacityPct <= 1 ? strategy.capacityPct * 100 : strategy.capacityPct;
  // curve: the strategy's own realized 30d series when it has data; otherwise
  // the joined leader's d30 PnL curve (same curve Home shows for this leader)
  const own30 = strategy.spark30?.length ? strategy.spark30 : strategy.spark;
  const leader30 = leader?.series.d30 ?? [];
  const useLeaderCurve = !own30.some((v) => v !== 0) && leader30.length >= 2;
  const curve = useLeaderCurve ? leader30 : own30;
  const pnl30 = curve.length ? curve[curve.length - 1] - curve[0] : 0;

  const basis = leader ? basisFor(leader.desc) : null;
  const icon = leader
    ? ((Icons as Record<string, (s?: number) => React.ReactNode>)[leader.icon] ?? Icons.zap)
    : null;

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
    setStopError(null);
    try {
      await prepareSignSend(connection, wallet as never, 'unsubscribe', owner, {
        sid: strategy.id,
      });
      setOffLocal(true);
      setConfirming(false);
      onChanged?.();
    } catch (e) {
      // wallet rejected or tx failed — subscription unchanged; say so
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setStopError(msg ? `Could not stop — ${msg}` : 'Could not stop. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card flex flex-col gap-3" data-testid={`strategy-card-${strategy.id}`}>
      <div className="flex items-center justify-between gap-3">
        <button type="button" className="flex min-w-0 items-center gap-2 text-left" onClick={onOpen}>
          {icon && (
            <span
              className="icon-lens"
              style={{ width: 36, height: 36, flexShrink: 0, borderRadius: 999, color: 'var(--accent)' }}
            >
              {icon(16)}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="t-card truncate">{strategy.name}</span>
              <span className="pill">Spot</span>
            </div>
            {leader && <p className="t-label truncate">{leader.desc}</p>}
          </div>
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
          {stopError && <p className="t-label pnl-neg">{stopError}</p>}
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

      {/* 30-day performance curve + PnL figure (leader curve is in USD) */}
      <button type="button" className="text-left" onClick={onOpen} aria-label={`${strategy.name} details`}>
        <div className="mb-1 flex items-center justify-between">
          <span className="stat-label">Performance · 30D</span>
          <span className={`t-pill ${pnl30 >= 0 ? 'pnl-pos' : 'pnl-neg'}`} style={{ fontWeight: 600 }}>
            {useLeaderCurve
              ? `${fmtUsdCompact(pnl30)} USD`
              : `${pnl30 >= 0 ? '+' : ''}${pnl30.toFixed(3)} SOL`}
          </span>
        </div>
        <AreaChart
          data={curve.length >= 2 ? curve : [0, 0]}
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

      {/* same operating-basis panel as the leader's Home card */}
      {basis && (
        <div>
          <button
            type="button"
            className="basis-toggle"
            aria-expanded={basisOpen}
            data-testid={`strategy-basis-${strategy.id}`}
            onClick={() => setBasisOpen((v) => !v)}
          >
            How it operates
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <div className="basis-body" data-open={basisOpen} data-testid={`strategy-basis-body-${strategy.id}`}>
            <div>
              <div className="basis-text">
                {basis.rows.map(([k, v]) => (
                  <p key={k} style={{ margin: '0 0 4px' }}>
                    <b>{k}.</b> {v}
                  </p>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {capacityPct >= 90 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="t-label">Nearly full</span>
            <span className="t-label">{Math.min(100, Math.round(capacityPct))}%</span>
          </div>
          <div className="capacity-track">
            <div className="capacity-fill" style={{ width: `${Math.min(100, capacityPct)}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}

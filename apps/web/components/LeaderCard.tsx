'use client';

// LeaderCard — a live leader strategy (user directive 2026-08-03): icon +
// name + one-line strategy description, always-on indicator, and RETURNS as
// the headline — % is the big figure, dollars stay small. PnL graphed across
// 1D / 7D / 30D / ALL; best operation of the month as a pill (side + coin +
// its return % + its dollar PnL). Wallet addresses never reach this layer —
// the API redaction guard hard-fails any payload that contains one.

import { useState } from 'react';
import type { LeaderPublic } from '@rexfun/shared';
import { AreaChart, Icons } from './ui';

type Win = keyof LeaderPublic['pnl']; // 'd1' | 'd7' | 'd30' | 'all'

const WINDOWS: { key: Win; label: string }[] = [
  { key: 'd1', label: '1D' },
  { key: 'd7', label: '7D' },
  { key: 'd30', label: '30D' },
  { key: 'all', label: 'ALL' },
];

/** signed % — one decimal under 100, whole numbers above */
export function fmtPctSigned(pct: number): string {
  const sign = pct < 0 ? '' : '+';
  return `${sign}${Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** compact signed USD — $61.9K reads faster than $61,923.41 on a card */
export function fmtUsdCompact(usd: number): string {
  const abs = Math.abs(usd);
  const sign = usd < 0 ? '-' : '+';
  const s =
    abs >= 1_000_000
      ? `${(abs / 1_000_000).toFixed(2)}M`
      : abs >= 1_000
        ? `${(abs / 1_000).toFixed(1)}K`
        : abs.toFixed(0);
  return `${sign}$${s}`;
}

export default function LeaderCard({ leader }: { leader: LeaderPublic }) {
  const [win, setWin] = useState<Win>('d30');
  const icon = (Icons as Record<string, (s?: number) => React.ReactNode>)[leader.icon] ?? Icons.zap;
  const pct = leader.pnlPct[win];
  const usd = leader.pnl[win];
  const series = leader.series[win];
  const up = pct >= 0;
  const bestWin = leader.bestWins[0];

  return (
    <article className="card flex flex-col" style={{ gap: 12, padding: 16 }} data-testid={`leader-card-${leader.id}`}>
      <div className="flex items-center gap-3">
        <span className="icon-lens" style={{ width: 40, height: 40, flexShrink: 0 }}>
          {icon(19)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="t-card truncate">{leader.name}</h3>
            {leader.active && (
              <span className="badge-pnl" data-testid={`leader-active-${leader.id}`}>
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: 6,
                    height: 6,
                    borderRadius: 99,
                    background: 'currentColor',
                    marginRight: 5,
                    verticalAlign: 'middle',
                  }}
                />
                Active
              </span>
            )}
          </div>
          <p className="t-label truncate">{leader.desc}</p>
        </div>
      </div>

      {/* returns headline: % big, dollars small — wraps cleanly on narrow screens */}
      <div className="flex flex-wrap items-end justify-between" style={{ gap: 8, rowGap: 10 }}>
        <div className="min-w-0">
          <span
            className={`t-balance block ${up ? 'pnl-pos' : 'pnl-neg'}`}
            style={{ fontSize: 28, lineHeight: 1.05 }}
            data-testid={`leader-pnl-${leader.id}`}
          >
            {fmtPctSigned(pct)}
          </span>
          <span className="t-label block" style={{ fontSize: 11 }} data-testid={`leader-usd-${leader.id}`}>
            {fmtUsdCompact(usd)} USD
          </span>
        </div>
        <div className="flex" style={{ gap: 5 }} role="tablist" aria-label={`${leader.name} PnL window`}>
          {WINDOWS.map((w) => (
            <button
              key={w.key}
              type="button"
              role="tab"
              aria-selected={win === w.key}
              aria-pressed={win === w.key}
              className="chip"
              style={{ padding: '4px 9px', fontSize: 11 }}
              data-testid={`leader-${leader.id}-win-${w.label}`}
              onClick={() => setWin(w.key)}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <AreaChart
        data={series.length >= 2 ? series : [0, 0]}
        width={326}
        height={84}
        up={up}
      />

      {bestWin && (
        <div className="flex items-center justify-between gap-2">
          <span className="stat-label">Best win · 30D</span>
          <span className="pill" data-testid={`leader-bestwin-${leader.id}`}>
            {bestWin.side} {bestWin.coin}
            <strong className="pnl-pos" style={{ marginLeft: 6 }}>
              {fmtPctSigned(bestWin.pnlPct)}
            </strong>
            <span className="t-label" style={{ marginLeft: 6, fontSize: 10 }}>
              {fmtUsdCompact(bestWin.pnlUsd)}
            </span>
          </span>
        </div>
      )}
    </article>
  );
}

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

/* Operating basis per strategy archetype — keyed by the desc prefix (the
 * part before "—"). Educational prose only: no addresses, no positions,
 * no fee figures (PRD hard rules). */
const BASIS: Record<string, { rows: [string, string][] }> = {
  Momentum: {
    rows: [
      ['Thesis', 'Strong directional moves persist longer than the market prices in.'],
      ['Entry', 'Joins confirmed directional expansion — never predicts the turn, follows it.'],
      ['Exit', 'Trailing stops ratchet behind price; winners run, losers are cut at structure.'],
      ['Risk', 'Position size scales with volatility; exposure drops fast in chop.'],
    ],
  },
  Scalper: {
    rows: [
      ['Thesis', 'Short-lived liquidity imbalances leave predictable micro-moves.'],
      ['Entry', 'High-frequency entries where order-flow shows one-sided pressure.'],
      ['Exit', 'Seconds-to-minutes holds; fixed small targets, immediate invalidation cuts.'],
      ['Risk', 'Many small independent bets — no single trade can matter.'],
    ],
  },
  'Mean reversion': {
    rows: [
      ['Thesis', 'In ranging regimes, extremes revert to value more often than they extend.'],
      ['Entry', 'Fades stretched moves at statistical extremes inside established ranges.'],
      ['Exit', 'Takes profit back at the mean; hard stop if the range breaks against it.'],
      ['Risk', 'Stands aside in trending regimes — regime filter gates every entry.'],
    ],
  },
  Breakout: {
    rows: [
      ['Thesis', 'Structural levels concentrate stops and orders; breaks travel far.'],
      ['Entry', 'Buys strength through key structural levels after compression.'],
      ['Exit', 'Asymmetric: small risk under the level, multiples of it on continuation.'],
      ['Risk', 'Sized so failed breaks cost a fraction of what real ones pay.'],
    ],
  },
  Rotation: {
    rows: [
      ['Thesis', 'Capital rotates; relative strength today predicts leadership tomorrow.'],
      ['Entry', 'Concentrates into what is outperforming the market basket.'],
      ['Exit', 'Rotates out as relative strength decays — momentum of the LEADERBOARD.'],
      ['Risk', 'Diversifies across the strongest names, never all-in on one.'],
    ],
  },
};

function basisFor(desc: string): { rows: [string, string][] } | null {
  const key = desc.split('—')[0]?.trim() ?? '';
  return BASIS[key] ?? null;
}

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
  const [basisOpen, setBasisOpen] = useState(false);
  const basis = basisFor(leader.desc);
  const icon = (Icons as Record<string, (s?: number) => React.ReactNode>)[leader.icon] ?? Icons.zap;
  const pct = leader.pnlPct[win];
  const usd = leader.pnl[win];
  const series = leader.series[win];
  const up = pct >= 0;

  return (
    <article className="card flex flex-col" style={{ gap: 12, padding: 16 }} data-testid={`leader-card-${leader.id}`}>
      <div className="flex items-center gap-3">
        <span
          className="icon-lens"
          style={{ width: 40, height: 40, flexShrink: 0, borderRadius: 999, color: 'var(--accent)' }}
        >
          {icon(18)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="t-card truncate">{leader.name}</h3>
            {leader.active && (
              /* reference badge grammar: quiet dark pill, live dot in accent */
              <span
                className="pill"
                data-testid={`leader-active-${leader.id}`}
                style={{ color: 'var(--text-1)', padding: '3px 10px' }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: 6,
                    height: 6,
                    borderRadius: 99,
                    background: 'var(--accent)',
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
            style={{ fontSize: 25, lineHeight: 1.05 }}
            data-testid={`leader-pnl-${leader.id}`}
          >
            {fmtPctSigned(pct)}
          </span>
          <span className="t-label block" style={{ fontSize: 10 }} data-testid={`leader-usd-${leader.id}`}>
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
              className="chip"
              // 36px min hit area (mobile touch target) with the compact look
              style={{ padding: '4px 8px', fontSize: 10, minHeight: 36, minWidth: 36 }}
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

      {basis && (
        <div>
          <button
            type="button"
            className="basis-toggle"
            aria-expanded={basisOpen}
            data-testid={`leader-basis-${leader.id}`}
            onClick={() => setBasisOpen((v) => !v)}
          >
            How it operates
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <div className="basis-body" data-open={basisOpen} data-testid={`leader-basis-body-${leader.id}`}>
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
    </article>
  );
}

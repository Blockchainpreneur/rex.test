'use client';

// Strategies tab.
//
// FUND_MODE (§6.1 v2, user directive 2026-08-12): there is exactly ONE
// strategy — the live copy. The screen shows the fund's real positions and
// fills in real time (10s poll upstream). Copy runs by ITSELF on every funded
// deposit — there is no subscribe/activate step anywhere, so none is rendered.
//
// Outside FUND_MODE the devnet multi-strategy list stays exactly as before.

import type { LeaderPublic, StrategyPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { FUND_MODE, type FundStrategy } from '@/lib/api';
import { fmtUsd, MASK } from '@/lib/format';
import { CardSkeleton } from './ui';
import StrategyCard from './StrategyCard';

/** HL-style price rendering: enough precision to be honest, never noisy. */
function fmtPx(px: number): string {
  if (!Number.isFinite(px) || px === 0) return '—';
  const digits = px >= 1000 ? 1 : px >= 10 ? 3 : 5;
  return px.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function fmtSize(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 5 });
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  return sameDay ? hm : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${hm}`;
}

function SideBadge({ side }: { side: 'long' | 'short' | 'buy' | 'sell' }) {
  const pos = side === 'long' || side === 'buy';
  return (
    <span
      className={pos ? 'pnl-pos' : 'pnl-neg'}
      style={{ fontSize: 11, fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase' }}
    >
      {side}
    </span>
  );
}

/** §6.1 v2 — the single always-on copy strategy, real book, real fills. */
function CopyStrategyView({
  strategy,
  loading,
}: {
  strategy: FundStrategy | undefined;
  loading: boolean;
}) {
  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Strategy</h1>
      </header>

      {loading && (
        <>
          <CardSkeleton />
          <CardSkeleton />
        </>
      )}

      {!loading && (
        <>
          {/* hero — identity + live status. Copy is automatic: state that, and
              never render an activation control (there is nothing to activate). */}
          <section className="t-card" data-testid="copy-strategy" style={{ display: 'grid', gap: 10 }}>
            <div className="flex items-center justify-between">
              <span style={{ fontSize: 17, fontWeight: 800 }}>{strategy?.name ?? 'REX Quant Copy'}</span>
              <span className="pill" data-testid="copy-status">
                {strategy?.live ? 'Live · Auto' : 'Reconnecting…'}
              </span>
            </div>
            <div>
              <span className="t-label">Strategy equity</span>
              <div style={{ fontSize: 26, fontWeight: 800 }} data-testid="copy-equity">
                {strategy?.live ? fmtUsd(strategy.equityUsd) : MASK}
              </div>
            </div>
            <p className="t-label" data-testid="copy-auto-note" style={{ margin: 0 }}>
              Mirrors an expert quant book position-for-position, sized to the pool — runs by
              itself the moment you fund. Nothing to activate.
            </p>
          </section>

          {/* open positions — the real book, per position */}
          <section className="flex flex-col" style={{ gap: 8 }}>
            <span className="t-label" style={{ padding: '0 2px' }}>Open positions</span>
            {(strategy?.positions ?? []).length === 0 ? (
              <div className="card" data-testid="copy-no-positions">
                <p className="t-label" style={{ margin: 0 }}>
                  No open positions right now — the copy engine is watching the book.
                </p>
              </div>
            ) : (
              (strategy?.positions ?? []).map((p) => (
                <div
                  key={p.coin}
                  className="card"
                  data-testid={`copy-pos-${p.coin}`}
                  style={{ padding: 14, borderRadius: 16, display: 'grid', gap: 8 }}
                >
                  <div className="flex items-center justify-between">
                    <span style={{ fontSize: 15, fontWeight: 800 }}>
                      {p.coin} <SideBadge side={p.side} />
                    </span>
                    <span
                      className={p.unrealizedUsd >= 0 ? 'pnl-pos' : 'pnl-neg'}
                      style={{ fontSize: 14, fontWeight: 700 }}
                    >
                      {p.unrealizedUsd >= 0 ? '+' : ''}
                      {fmtUsd(p.unrealizedUsd)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between" style={{ fontSize: 12 }}>
                    <span className="t-label">Size {fmtSize(p.size)}</span>
                    <span className="t-label">Entry {fmtPx(p.entryPx)}</span>
                    <span className="t-label">Mark {fmtPx(p.markPx)}</span>
                  </div>
                </div>
              ))
            )}
          </section>

          {/* recent trades — real fills as they happen */}
          <section className="flex flex-col" style={{ gap: 8 }}>
            <span className="t-label" style={{ padding: '0 2px' }}>Recent trades</span>
            {(strategy?.fills ?? []).length === 0 ? (
              <div className="card" data-testid="copy-no-fills">
                <p className="t-label" style={{ margin: 0 }}>No trades yet — they appear here in real time.</p>
              </div>
            ) : (
              (strategy?.fills ?? []).map((f, i) => (
                <div
                  key={`${f.timeMs}-${i}`}
                  className="card"
                  data-testid="copy-fill"
                  style={{ padding: '10px 14px', borderRadius: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}
                >
                  <span style={{ fontWeight: 700 }}>
                    {f.coin} <SideBadge side={f.side} />
                  </span>
                  <span className="t-label">{fmtSize(f.size)} @ {fmtPx(f.px)}</span>
                  <span className="t-label">{fmtTime(f.timeMs)}</span>
                </div>
              ))
            )}
          </section>
        </>
      )}
    </div>
  );
}

export default function StrategiesTab({
  vault,
  strategies,
  leaders,
  trades,
  fundStrategy,
  fundStrategyLoading,
  onOpenStrategy,
  onChanged,
}: {
  owner: string;
  vault: VaultPublic;
  strategies: StrategyPublic[] | undefined;
  leaders: LeaderPublic[] | undefined;
  trades: TradePublic[];
  fundStrategy?: FundStrategy;
  fundStrategyLoading?: boolean;
  onOpenStrategy: (sid: number) => void;
  onChanged: () => void;
}) {
  if (FUND_MODE) {
    return <CopyStrategyView strategy={fundStrategy} loading={fundStrategyLoading ?? false} />;
  }

  const subscribedIds = new Set(Object.keys(vault.allocBySid).map(Number));
  const sorted = [...(strategies ?? [])].sort(
    (a, b) => Number(subscribedIds.has(b.id)) - Number(subscribedIds.has(a.id)),
  );
  const leaderById = new Map((leaders ?? []).map((l) => [l.id, l]));

  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Strategies</h1>
      </header>
      {strategies === undefined && (
        <>
          <CardSkeleton />
          <CardSkeleton />
        </>
      )}
      {strategies !== undefined && sorted.length === 0 && (
        <div className="card">
          <p className="t-label">Strategies are being onboarded — check back shortly</p>
        </div>
      )}
      {sorted.map((s) => (
        <StrategyCard
          key={s.id}
          strategy={s}
          leader={s.leaderId !== undefined ? leaderById.get(s.leaderId) : undefined}
          trades={trades}
          subscribed={subscribedIds.has(s.id)}
          onOpen={() => onOpenStrategy(s.id)}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

'use client';

// Home — PRD §6.1. Balance (privacy-masked, USD↔SOL tap), 24h Δ + sparkline
// (realized only — discrete steps), tiles ×4, subscribed strategies + Discover,
// recent completed trades.

import { useMemo } from 'react';
import type { StrategyPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import {
  fmtSol,
  fmtUsd,
  lamportsToSol,
  MASK,
  realizedDelta,
  realizedSeries,
} from '@/lib/format';
import type { SheetState } from './AppShell';
import type { Tab } from './TabBar';
import { AreaChart, Brand, CardSkeleton, Icons } from './ui';
import StrategyCard from './StrategyCard';
import { TradeCard } from './ActivityTab';

const TILES: { id: 'deposit' | 'withdraw' | 'referrals' | 'history'; label: string; icon: (s?: number) => React.ReactNode }[] = [
  { id: 'deposit', label: 'Deposit', icon: Icons.deposit },
  { id: 'withdraw', label: 'Withdraw', icon: Icons.withdraw },
  { id: 'referrals', label: 'Referrals', icon: Icons.referrals },
  { id: 'history', label: 'History', icon: Icons.history },
];

export default function Home({
  vault,
  strategies,
  trades,
  balanceBump,
  onOpenSheet,
  onTab,
  onShareTrade,
}: {
  vault: VaultPublic;
  strategies: StrategyPublic[] | undefined;
  trades: TradePublic[];
  balanceBump: number;
  onOpenSheet: (s: SheetState) => void;
  onTab: (t: Tab) => void;
  onShareTrade: (t: TradePublic) => void;
}) {
  const { privacy, togglePrivacy, currency, toggleCurrency, solPrice } = useSettings();

  const totalSol = lamportsToSol(vault.totalBalanceLamports);
  const nowS = Math.floor(Date.now() / 1000);
  const delta24 = useMemo(() => realizedDelta(trades, nowS - 86_400), [trades, nowS]);
  const spark7d = useMemo(() => realizedSeries(trades, undefined, nowS - 7 * 86_400), [trades, nowS]);

  const subscribedIds = new Set(Object.keys(vault.allocBySid).map(Number));
  const subscribed = (strategies ?? []).filter((s) => subscribedIds.has(s.id));
  const discover = (strategies ?? []).filter((s) => !subscribedIds.has(s.id));

  const openTile = (id: (typeof TILES)[number]['id']) => {
    if (id === 'history') onTab('activity');
    else onOpenSheet({ kind: id });
  };

  return (
    <div className="stagger flex flex-col" style={{ gap: 'var(--gap)' }}>
      {/* header */}
      <header className="flex items-center justify-between py-2">
        <Brand size={22} />
        <button type="button" aria-label="Notifications" className="text-2">
          {Icons.bell(20)}
        </button>
      </header>

      {/* balance */}
      <section className="py-2">
        <div className="flex items-center gap-2">
          <span className="t-label">Total Balance</span>
          <button
            type="button"
            aria-label="Toggle privacy"
            data-testid="privacy-eye"
            className="text-2"
            onClick={togglePrivacy}
          >
            {privacy ? Icons.eyeOff(16) : Icons.eye(16)}
          </button>
        </div>
        <button
          type="button"
          aria-label="Toggle currency"
          data-testid="total-balance"
          className="text-left"
          onClick={toggleCurrency}
        >
          <span key={balanceBump} className={`t-balance block ${balanceBump > 0 ? 'balance-step' : ''}`}>
            {privacy
              ? MASK
              : currency === 'usd'
                ? fmtUsd(totalSol * solPrice)
                : fmtSol(totalSol)}
          </span>
        </button>
        <div className="mt-1 flex items-center gap-3">
          <span className={`t-metric ${delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}`} data-testid="delta-24h">
            {privacy ? MASK : `${fmtSol(delta24, { sign: true })} · 24h`}
          </span>
          <span className="stat-label">Realized · 7D →</span>
        </div>
        {/* the growth panorama — realized equity, discrete steps (§6.1) */}
        <div className="mt-3">
          <AreaChart data={spark7d} width={358} height={96} />
        </div>
      </section>

      {/* tiles ×4 */}
      <section className="grid grid-cols-4" style={{ gap: 'var(--gap)' }}>
        {TILES.map((t) => (
          <button
            key={t.id}
            type="button"
            className="tile"
            data-testid={`tile-${t.id}`}
            onClick={() => openTile(t.id)}
          >
            <span className="icon-lens" style={{ width: 34, height: 34 }}>{t.icon(18)}</span>
            <span className="t-label">{t.label}</span>
          </button>
        ))}
      </section>

      {/* strategies */}
      <section className="mt-2 flex flex-col" style={{ gap: 'var(--gap)' }}>
        <h2 className="t-section">Strategies</h2>
        {strategies === undefined && <CardSkeleton />}
        {strategies !== undefined && subscribed.length === 0 && (
          <div className="card">
            <p className="t-label">
              {totalSol <= 0 ? 'Deposit SOL to start copying' : 'Pick a strategy below to start copying'}
            </p>
          </div>
        )}
        {subscribed.map((s) => (
          <StrategyCard
            key={s.id}
            strategy={s}
            trades={trades}
            subscribed
            onOpen={() => onOpenSheet({ kind: 'strategy', sid: s.id })}
          />
        ))}
        {discover.length > 0 && (
          <>
            <h2 className="t-section mt-2">Discover</h2>
            {discover.map((s) => (
              <StrategyCard
                key={s.id}
                strategy={s}
                trades={trades}
                subscribed={false}
                onOpen={() => onOpenSheet({ kind: 'strategy', sid: s.id })}
              />
            ))}
          </>
        )}
      </section>

      {/* recent trades — completed only (§6.1) */}
      <section className="mt-2 flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
        <h2 className="t-section">Recent trades</h2>
        {trades.length === 0 && (
          <div className="card">
            <p className="t-label">Completed trades appear here once your first copy closes</p>
          </div>
        )}
        {trades.slice(0, 5).map((t) => (
          <TradeCard key={t.id} trade={t} onShare={onShareTrade} />
        ))}
      </section>
    </div>
  );
}

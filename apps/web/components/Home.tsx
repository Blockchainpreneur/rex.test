'use client';

// Home — immersive wallet (Apple-Card grammar): the vault card as a physical
// hero object with the balance engraved on it, daily realized PnL bars, hit-
// rate ring, tiles ×4, strategies, recent completed trades. §6.1 contracts
// intact: privacy eye masks app-wide, USD↔SOL tap persisted, realized-only Δ.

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
import { AreaChart, BarChart, Brand, CardSkeleton, Icons, RexMark, Ring } from './ui';
import StrategyCard from './StrategyCard';
import { TradeCard } from './ActivityTab';

const TILES: { id: 'deposit' | 'withdraw' | 'referrals' | 'history'; label: string; icon: (s?: number) => React.ReactNode }[] = [
  { id: 'deposit', label: 'Deposit', icon: Icons.deposit },
  { id: 'withdraw', label: 'Withdraw', icon: Icons.withdraw },
  { id: 'referrals', label: 'Referrals', icon: Icons.referrals },
  { id: 'history', label: 'History', icon: Icons.history },
];

const DAY = 86_400;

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
  const delta24 = useMemo(() => realizedDelta(trades, nowS - DAY), [trades, nowS]);
  const spark7d = useMemo(() => realizedSeries(trades, undefined, nowS - 7 * DAY), [trades, nowS]);

  // daily realized PnL, last 7 calendar days (bars — Apple-Card weekly grammar)
  const { dayVals, dayLabels } = useMemo(() => {
    const vals: number[] = [];
    const labels: string[] = [];
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    for (let d = 6; d >= 0; d--) {
      const from = Math.floor(startOfToday.getTime() / 1000) - d * DAY;
      const to = from + DAY;
      vals.push(
        trades
          .filter((t) => t.exitTs >= from && t.exitTs < to)
          .reduce((acc, t) => acc + t.sizeSol * (t.pnlPct / 100), 0),
      );
      labels.push('SMTWTFS'[new Date(from * 1000).getDay()]);
    }
    return { dayVals: vals, dayLabels: labels };
  }, [trades]);

  // personal hit rate — % of completed copies closed in profit
  const hitRate = useMemo(() => {
    if (trades.length === 0) return null;
    return (trades.filter((t) => t.pnlPct > 0).length / trades.length) * 100;
  }, [trades]);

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

      {/* the vault card — balance engraved on the object */}
      <section className="py-1">
        <div className="vault-card">
          <div className="flex items-start justify-between">
            <RexMark size={30} />
            <span className="vault-kicker">Quant agentic trading</span>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="vault-kicker">Total Balance</span>
              <button
                type="button"
                aria-label="Toggle privacy"
                data-testid="privacy-eye"
                style={{ opacity: 0.55 }}
                onClick={togglePrivacy}
              >
                {privacy ? Icons.eyeOff(15) : Icons.eye(15)}
              </button>
            </div>
            <button
              type="button"
              aria-label="Toggle currency"
              data-testid="total-balance"
              className="text-left"
              onClick={toggleCurrency}
            >
              <span key={balanceBump} className={`vault-balance block ${balanceBump > 0 ? 'balance-step' : ''}`}>
                {privacy
                  ? MASK
                  : currency === 'usd'
                    ? fmtUsd(totalSol * solPrice)
                    : fmtSol(totalSol)}
              </span>
            </button>
            <span
              className={`t-metric mt-1 block ${delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}`}
              data-testid="delta-24h"
            >
              {privacy ? MASK : `${fmtSol(delta24, { sign: true })} · 24h`}
            </span>
          </div>
        </div>
      </section>

      {/* performance instruments — bars + ring, figures over words */}
      <section className="grid grid-cols-5" style={{ gap: 'var(--gap)' }}>
        <div className="card col-span-3 flex flex-col justify-between gap-2" style={{ padding: 14 }}>
          <span className="stat-label">Realized · Daily</span>
          <BarChart values={privacy ? dayVals.map(() => 0) : dayVals} labels={dayLabels} height={92} />
        </div>
        <div className="card col-span-2 flex flex-col items-center justify-center gap-1" style={{ padding: 14 }}>
          <Ring
            value={hitRate ?? 0}
            size={104}
            figure={privacy ? MASK : hitRate == null ? '—' : `${hitRate.toFixed(0)}%`}
            label="Hit rate"
          />
        </div>
      </section>

      {/* 7D growth panorama — realized equity, discrete steps (§6.1) */}
      <section className="card flex flex-col gap-2" style={{ padding: 14 }}>
        <div className="flex items-center justify-between">
          <span className="stat-label">Realized equity · 7D</span>
          <span className="pill">Live</span>
        </div>
        <AreaChart data={privacy ? [0, 0] : spark7d} width={358} height={84} />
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

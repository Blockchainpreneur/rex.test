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
import { AreaChart, BarChart, Brand, CardSkeleton, Icons, Ring } from './ui';
import { fmtPct } from '@/lib/format';
import { RISK_LABELS } from './StrategyCard';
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
  guest = false,
}: {
  vault: VaultPublic;
  strategies: StrategyPublic[] | undefined;
  trades: TradePublic[];
  balanceBump: number;
  onOpenSheet: (s: SheetState) => void;
  onTab: (t: Tab) => void;
  onShareTrade: (t: TradePublic) => void;
  guest?: boolean;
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

      {/* balance panel — figure + delta badge + spectral spark + action orbs */}
      <section className="card flex flex-col" style={{ gap: 14, padding: 18 }}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="t-label">Total Balance</span>
              <span className={`badge-pnl ${delta24 >= 0 ? '' : 'neg'}`}>
                {privacy
                  ? MASK
                  : totalSol <= 0
                    ? '+0.00%'
                    : `${delta24 >= 0 ? '+' : ''}${((delta24 / Math.max(totalSol - delta24, 1e-9)) * 100).toFixed(2)}%`}
              </span>
              <button
                type="button"
                aria-label="Toggle privacy"
                data-testid="privacy-eye"
                className="text-2"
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
              <span
                key={balanceBump}
                className={`t-balance block ${balanceBump > 0 ? 'balance-step' : ''}`}
                style={{ fontSize: 34 }}
              >
                {privacy
                  ? MASK
                  : currency === 'usd'
                    ? fmtUsd(totalSol * solPrice)
                    : fmtSol(totalSol)}
              </span>
            </button>
            <span
              className={`t-label mt-0.5 block ${delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}`}
              data-testid="delta-24h"
            >
              {privacy ? MASK : `${fmtSol(delta24, { sign: true })} · 24h`}
            </span>
          </div>
          <div style={{ width: 128, flexShrink: 0, paddingTop: 6 }}>
            <AreaChart data={privacy ? [0, 0] : spark7d} width={128} height={52} variant="spectral" />
          </div>
        </div>

        <div className="flex items-start" style={{ gap: 8 }}>
          {TILES.map((t) => (
            <button
              key={t.id}
              type="button"
              className="action-orb"
              data-testid={`tile-${t.id}`}
              onClick={() => openTile(t.id)}
            >
              <span className="orb">{t.icon(20)}</span>
              <span className="t-label" style={{ fontSize: 11 }}>{t.label}</span>
            </button>
          ))}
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

      {/* strategies */}
      <section className="mt-2 flex flex-col" style={{ gap: 'var(--gap)' }}>
        <h2 className="t-section">Strategies</h2>
        {strategies === undefined && <CardSkeleton />}
        {strategies !== undefined && subscribed.length === 0 && (
          <div className="card">
            <p className="t-label">
              {guest
                ? 'Connect your wallet to start copying — every strategy below is live'
                : totalSol <= 0
                  ? 'Deposit SOL to start copying'
                  : 'Pick a strategy below to start copying'}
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
        {guest &&
          discover.map((s) => (
            <StrategyCard
              key={s.id}
              strategy={s}
              trades={trades}
              subscribed={false}
              onOpen={() => onOpenSheet({ kind: 'strategy', sid: s.id })}
            />
          ))}
        {!guest && discover.length > 0 && (
          <>
            <h2 className="t-section mt-2">Discover</h2>
            {/* asset-quote grid — name, live ROI, neutral mini-chart */}
            <div className="grid grid-cols-2" style={{ gap: 'var(--gap)' }}>
              {discover.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="asset-tile"
                  data-testid={`asset-tile-${s.id}`}
                  onClick={() => onOpenSheet({ kind: 'strategy', sid: s.id })}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="t-card truncate">${s.name.toUpperCase()}</span>
                    <span className="pill">{RISK_LABELS[s.riskBand]}</span>
                  </div>
                  <AreaChart data={s.spark30?.length ? s.spark30 : s.spark} width={140} height={44} variant="mono" />
                  <span className={`t-metric ${s.roi7d >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
                    {fmtPct(s.roi7d)}
                  </span>
                </button>
              ))}
            </div>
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

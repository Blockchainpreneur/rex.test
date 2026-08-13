'use client';

// Wallet tab — the user's personal investment metrics (user directive
// 2026-08-03: moved here from Home): balance panel with spectral spark and
// action orbs, daily realized bars, hit-rate ring, 7D realized equity — plus
// address, settings (theme, currency, privacy, daily share §6.5), disconnect.

import { useMemo, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import type { HlPoolPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import {
  fmtSol,
  fmtUsd,
  lamportsToSol,
  MASK,
  realizedDelta,
  realizedSeries,
  shortAddr,
} from '@/lib/format';
import type { SheetState } from './AppShell';
import type { Tab } from './TabBar';
import { AreaChart, BarChart, Icons, Ring, Toggle } from './ui';
import { FUND_MODE } from '@/lib/api';
import FundPanel from './FundPanel';

const TILES: { id: 'deposit' | 'withdraw' | 'referrals' | 'history'; label: string; icon: (s?: number) => React.ReactNode }[] = [
  { id: 'deposit', label: 'Deposit', icon: Icons.deposit },
  { id: 'withdraw', label: 'Withdraw', icon: Icons.withdraw },
  { id: 'referrals', label: 'Referrals', icon: Icons.referrals },
  { id: 'history', label: 'History', icon: Icons.history },
];

const DAY = 86_400;

export default function WalletTab({
  owner,
  vault,
  trades,
  hl,
  onOpenSheet,
  onTab,
}: {
  owner: string;
  vault: VaultPublic;
  trades: TradePublic[];
  hl?: HlPoolPublic;
  onOpenSheet: (s: SheetState) => void;
  onTab: (t: Tab) => void;
}) {
  const { disconnect } = useWallet();
  const {
    theme,
    setTheme,
    privacy,
    togglePrivacy,
    currency,
    toggleCurrency,
    shareEnabled,
    setShareEnabled,
    solPrice,
  } = useSettings();
  const [copied, setCopied] = useState(false);

  const totalSol = lamportsToSol(vault.totalBalanceLamports);
  // now is captured inside each memo — a bare Date.now() in deps defeats memoization
  const delta24 = useMemo(() => realizedDelta(trades, Math.floor(Date.now() / 1000) - DAY), [trades]);
  const spark7d = useMemo(
    () => realizedSeries(trades, undefined, Math.floor(Date.now() / 1000) - 7 * DAY),
    [trades],
  );

  // daily realized PnL, last 7 calendar days (Apple-Card weekly grammar)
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

  const copyAddr = async () => {
    try {
      await navigator.clipboard.writeText(owner);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const openTile = (id: (typeof TILES)[number]['id']) => {
    if (id === 'history') onTab('activity');
    else onOpenSheet({ kind: id });
  };

  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Wallet</h1>
      </header>

      {owner && (
        <button type="button" className="card flex items-center justify-between" onClick={() => void copyAddr()}>
          <span className="t-metric">{shortAddr(owner)}</span>
          <span className="t-label flex items-center gap-1">
            {copied ? 'Copied' : 'Copy'} {Icons.copy(14)}
          </span>
        </button>
      )}

      {/* M6 mainnet fund surface (PRD-MAINNET §6.1) — dual balances +
          deposit address + withdraw pipeline; hidden outside fund mode */}
      {FUND_MODE && owner ? <FundPanel owner={owner} privacy={privacy} /> : null}

      {/* balance panel — figure + delta + spectral spark + action orbs.
          In FUND_MODE the FundPanel above is the ONE authoritative balance;
          the devnet-vault figure + spark are hidden so the user never sees two
          contradictory totals. The action orbs stay (they're navigation). */}
      <section className="card flex flex-col" style={{ gap: 14, padding: 18 }}>
        {!FUND_MODE && (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="t-label">Total Balance</span>
                <button
                  type="button"
                  aria-label="Toggle privacy"
                  className="text-2"
                  onClick={togglePrivacy}
                >
                  {privacy ? Icons.eyeOff(15) : Icons.eye(15)}
                </button>
              </div>
              <button type="button" aria-label="Toggle currency" className="text-left" onClick={toggleCurrency}>
                <span className="t-balance block" style={{ fontSize: 32 }}>
                  {privacy ? MASK : currency === 'usd' ? fmtUsd(totalSol * solPrice) : fmtSol(totalSol)}
                </span>
              </button>
              <span className={`t-label mt-0.5 block ${delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
                {privacy ? MASK : `${fmtSol(delta24, { sign: true })} · 24h`}
              </span>
            </div>
            <div style={{ width: 128, flexShrink: 0, paddingTop: 6 }}>
              <AreaChart data={privacy ? [0, 0] : spark7d} width={128} height={52} variant="spectral" />
            </div>
          </div>
        )}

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

      {/* §2.4b — the USDC half of deposits, copying every strategy from ONE
          shared balance; aggregates only, wallets never rendered */}
      {hl?.funded && (
        <section className="card flex flex-col gap-2" data-testid="hl-pool" style={{ padding: 16 }}>
          <div className="flex items-center justify-between">
            <span className="t-label">Strategy pool · USDC</span>
            <span className="pill">Live</span>
          </div>
          <span className="t-balance" style={{ fontSize: 26 }}>
            {privacy ? MASK : fmtUsd(hl.equityUsd)}
          </span>
          <div className="flex items-center justify-between">
            <span className="t-label">Free margin</span>
            <span className="t-metric">{privacy ? MASK : fmtUsd(hl.usdcFree)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="t-label">Unrealized PnL</span>
            <span className={`t-metric ${hl.unrealizedUsd >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
              {privacy ? MASK : fmtUsd(hl.unrealizedUsd, { sign: true })}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="t-label">Realized PnL</span>
            <span className={`t-metric ${hl.realizedUsd >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
              {privacy ? MASK : fmtUsd(hl.realizedUsd, { sign: true })}
            </span>
          </div>
        </section>
      )}

      {/* devnet-vault SOL breakdown — hidden in FUND_MODE (the mainnet fund has
          no per-vault free-SOL / realized-PnL concept; the FundPanel is truth). */}
      {!FUND_MODE && (
        <div className="card flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="t-label">Free SOL</span>
            <span className="t-metric">{privacy ? MASK : fmtSol(vault.freeSol)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="t-label">Realized PnL</span>
            <span className={`t-metric ${vault.realizedPnlSol >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
              {privacy ? MASK : fmtSol(vault.realizedPnlSol, { sign: true })}
            </span>
          </div>
        </div>
      )}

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

      <h2 className="t-section mt-2">Settings</h2>
      <div className="card flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <span className="t-metric">Theme</span>
          <button
            type="button"
            className="chip flex items-center gap-2"
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? Icons.moon(16) : Icons.sun(16)}
            <span className="t-pill">{theme === 'dark' ? 'Dark' : 'Light'}</span>
          </button>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Display currency</span>
          <button type="button" className="chip" onClick={toggleCurrency}>
            {currency === 'usd' ? 'USD' : 'SOL'}
          </button>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Privacy mask</span>
          <Toggle checked={privacy} onChange={togglePrivacy} label="Privacy mask" />
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Daily share card</span>
          <Toggle checked={shareEnabled} onChange={setShareEnabled} label="Daily share card" />
        </div>
      </div>

      {owner && (
        <button type="button" className="btn btn-danger-text" onClick={() => void disconnect()}>
          Disconnect
        </button>
      )}
    </div>
  );
}

'use client';

// Home (user directive 2026-08-03): a discreet balance row + Fund CTA on top;
// the protagonists are the live leader strategies — icon, description, PnL
// graphed across 1D/7D/30D/ALL, best 30D win. Personal investment metrics
// live in the Wallet tab. §6.1 contracts intact: privacy eye masks app-wide,
// USD↔SOL tap persisted, realized-only Δ.

import { useMemo } from 'react';
import type { LeaderPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import { fmtSol, fmtUsd, lamportsToSol, MASK, realizedDelta } from '@/lib/format';
import type { SheetState } from './AppShell';
import { Brand, CardSkeleton, Icons } from './ui';
import LeaderCard from './LeaderCard';
import { TradeCard } from './ActivityTab';

const DAY = 86_400;

export default function Home({
  vault,
  leaders,
  trades,
  tradesLoaded = true,
  balanceBump,
  onOpenSheet,
  onShareTrade,
  guest = false,
}: {
  vault: VaultPublic;
  leaders: LeaderPublic[] | undefined;
  trades: TradePublic[];
  tradesLoaded?: boolean;
  balanceBump: number;
  onOpenSheet: (s: SheetState) => void;
  onShareTrade: (t: TradePublic) => void;
  guest?: boolean;
}) {
  const { privacy, togglePrivacy, currency, toggleCurrency, solPrice } = useSettings();

  const totalSol = lamportsToSol(vault.totalBalanceLamports);
  // now captured INSIDE the memo: a bare Date.now() in deps changes every
  // render and turns the memo into a no-op re-computation.
  const delta24 = useMemo(() => realizedDelta(trades, Math.floor(Date.now() / 1000) - DAY), [trades]);
  const sortedLeaders = useMemo(
    () => [...(leaders ?? [])].sort((a, b) => b.pnlPct.d30 - a.pnlPct.d30), // best monthly return first
    [leaders],
  );

  return (
    <div className="stagger flex flex-col" style={{ gap: 'var(--gap)' }}>
      {/* header */}
      {/* no dead controls: the bell returns when notifications exist */}
      <header className="flex items-center justify-between py-2">
        <Brand size={22} />
      </header>

      {/* refer & earn — hero banner (user directive 2026-08-03): $10 + 5% of
          all-time profits per funded invite; opens the referrals sheet
          (guests are routed to the wallet modal by AppShell) */}
      <button
        type="button"
        className="refer-banner"
        data-testid="refer-banner"
        aria-label="Referral program — invite friends and earn"
        onClick={() => onOpenSheet({ kind: 'referrals' })}
      >
        <div className="min-w-0">
          <span className="refer-title block">Refer &amp; earn</span>
          <span className="refer-sub block">
            <b>$10</b> for every friend who funds — plus <b>5%</b> of their profits, for life.
          </span>
          <span className="refer-cta">
            Start earning
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12h14" /><path d="m13 6 6 6-6 6" />
            </svg>
          </span>
        </div>
        <span className="refer-gift" aria-hidden="true">
          <svg width="82" height="82" viewBox="0 0 96 96" fill="none">
            {/* glass gift box */}
            <rect x="18" y="40" width="52" height="38" rx="7" fill="rgba(74,222,128,0.12)" stroke="rgba(255,255,255,0.85)" strokeWidth="2.6" />
            <rect x="14" y="28" width="60" height="14" rx="6" fill="rgba(74,222,128,0.2)" stroke="rgba(255,255,255,0.85)" strokeWidth="2.6" />
            <path d="M44 28v50M44 28c-8 0-14-4-14-9 0-4 3-6 7-6 5 0 7 8 7 15Zm0 0c8 0 14-4 14-9 0-4-3-6-7-6-5 0-7 8-7 15Z" stroke="rgba(255,255,255,0.85)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
            {/* coin sliding out */}
            <circle cx="72" cy="66" r="15" fill="#12150c" stroke="#4ade80" strokeWidth="2.6" />
            <path d="M72 59v14M76 61.5c-1-1.2-2.4-1.8-4-1.8-2.4 0-4.2 1.3-4.2 3.2 0 4.2 8.4 2 8.4 6.1 0 1.9-1.8 3.2-4.2 3.2-1.6 0-3-.6-4-1.8" stroke="#4ade80" strokeWidth="2.2" strokeLinecap="round" />
            {/* sparkles */}
            <path d="M14 16l1.6 4 4 1.6-4 1.6-1.6 4-1.6-4-4-1.6 4-1.6Z" fill="rgba(74,222,128,0.9)" />
            <path d="M82 10l1.2 3 3 1.2-3 1.2-1.2 3-1.2-3-3-1.2 3-1.2Z" fill="rgba(255,255,255,0.8)" />
          </svg>
        </span>
      </button>

      {/* balance — discreet single row; Fund is the only CTA */}
      <section className="card flex items-center justify-between gap-3" style={{ padding: '14px 16px' }}>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="t-label">Balance</span>
            <button
              type="button"
              aria-label="Toggle privacy"
              data-testid="privacy-eye"
              className="text-2"
              onClick={togglePrivacy}
            >
              {privacy ? Icons.eyeOff(14) : Icons.eye(14)}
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
              style={{ fontSize: 24 }}
            >
              {privacy
                ? MASK
                : currency === 'usd'
                  ? fmtUsd(totalSol * solPrice)
                  : fmtSol(totalSol)}
            </span>
          </button>
          <span
            className={`t-label block ${delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}`}
            data-testid="delta-24h"
            style={{ fontSize: 11 }}
          >
            {privacy ? MASK : `${fmtSol(delta24, { sign: true })} · 24h`}
          </span>
        </div>
        <button
          type="button"
          className="btn"
          style={{ width: 'auto', padding: '10px 22px', flexShrink: 0 }}
          data-testid="fund"
          onClick={() => onOpenSheet({ kind: 'deposit' })}
        >
          {Icons.deposit(15)} Fund
        </button>
      </section>

      {/* leader strategies — the protagonists */}
      <section className="flex flex-col" style={{ gap: 'var(--gap)' }}>
        <h2 className="t-section">Strategies</h2>
        {leaders === undefined && (
          <>
            <CardSkeleton />
            <CardSkeleton />
          </>
        )}
        {leaders !== undefined && leaders.length === 0 && (
          <div className="card">
            <p className="t-label">Live strategy metrics are warming up — back in a moment</p>
          </div>
        )}
        {sortedLeaders.map((l) => (
          <LeaderCard key={l.id} leader={l} />
        ))}
        {guest && leaders !== undefined && leaders.length > 0 && (
          <p className="t-label px-1">
            Connect your wallet to copy these strategies — every one is live right now
          </p>
        )}
      </section>

      {/* recent trades — completed only (§6.1) */}
      <section className="mt-2 flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
        <h2 className="t-section">Recent trades</h2>
        {!tradesLoaded && trades.length === 0 && <CardSkeleton />}
        {tradesLoaded && trades.length === 0 && (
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

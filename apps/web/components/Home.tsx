'use client';

// Home (user directive 2026-08-03): a discreet balance row + Fund CTA on top;
// the protagonists are the live leader strategies — icon, description, PnL
// graphed across 1D/7D/30D/ALL, best 30D win. Personal investment metrics
// live in the Wallet tab. §6.1 contracts intact: privacy eye masks app-wide,
// USD↔SOL tap persisted, realized-only Δ.

import { useMemo } from 'react';
import type { HlPoolPublic, LeaderPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import { fmtSol, fmtUsd, lamportsToSol, MASK, realizedDelta } from '@/lib/format';
import type { SheetState } from './AppShell';
import { Brand, CardSkeleton, Icons } from './ui';
import LeaderCard from './LeaderCard';
import { TradeCard } from './ActivityTab';

const DAY = 86_400;

export default function Home({
  vault,
  hl,
  leaders,
  trades,
  tradesLoaded = true,
  balanceBump,
  onOpenSheet,
  onShareTrade,
  onGoStrategies,
  guest = false,
}: {
  vault: VaultPublic;
  hl?: HlPoolPublic;
  leaders: LeaderPublic[] | undefined;
  trades: TradePublic[];
  tradesLoaded?: boolean;
  balanceBump: number;
  onOpenSheet: (s: SheetState) => void;
  onShareTrade: (t: TradePublic) => void;
  onGoStrategies?: () => void;
  guest?: boolean;
}) {
  const { privacy, togglePrivacy, currency, toggleCurrency, solPrice } = useSettings();

  // §2.4b accounting without double counting: the HL pool's credited USD is
  // backed by SOL that still sits in the vault (devnet paper) — so the pool
  // contributes only its PnL to the total, its equity to "Strategy Bal.",
  // and its backing is subtracted from "Available".
  const hlEquity = hl?.funded ? hl.equityUsd : 0;
  const hlCredited = hl?.funded ? hl.creditedUsd : 0;
  const totalSol = lamportsToSol(vault.totalBalanceLamports) + (hlEquity - hlCredited) / solPrice;
  const deployedSol = useMemo(
    () => lamportsToSol(Object.values(vault.deployedBySid).reduce((s, v) => s + v, 0)),
    [vault.deployedBySid],
  );
  const strategySol = deployedSol + hlEquity / solPrice;
  const availableSol = Math.max(0, vault.freeSol - hlCredited / solPrice);
  const hasAllocations = Object.keys(vault.allocBySid).length > 0;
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
          <span className="refer-title block">Refer &amp; Earn!</span>
          <span className="refer-sub block">
            <b>$10</b> for every friend who funds — plus <b>5%</b> of their profits, for life.
          </span>
          <span className="refer-cta">
            Earn Now
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12h14" /><path d="m13 6 6 6-6 6" />
            </svg>
          </span>
        </div>
        <span className="refer-gift" aria-hidden="true">
          <svg width="82" height="82" viewBox="0 0 96 96" fill="none">
            {/* glass gift box — REX logo-green family */}
            <rect x="18" y="40" width="52" height="38" rx="7" fill="rgba(78,203,106,0.14)" stroke="rgba(222,242,226,0.9)" strokeWidth="2.6" />
            <rect x="14" y="28" width="60" height="14" rx="6" fill="rgba(78,203,106,0.24)" stroke="rgba(222,242,226,0.9)" strokeWidth="2.6" />
            <path d="M44 28v50M44 28c-8 0-14-4-14-9 0-4 3-6 7-6 5 0 7 8 7 15Zm0 0c8 0 14-4 14-9 0-4-3-6-7-6-5 0-7 8-7 15Z" stroke="rgba(222,242,226,0.9)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
            {/* coin sliding out */}
            <circle cx="72" cy="66" r="15" fill="#0e130f" stroke="#4ecb6a" strokeWidth="2.6" />
            <path d="M72 59v14M76 61.5c-1-1.2-2.4-1.8-4-1.8-2.4 0-4.2 1.3-4.2 3.2 0 4.2 8.4 2 8.4 6.1 0 1.9-1.8 3.2-4.2 3.2-1.6 0-3-.6-4-1.8" stroke="#4ecb6a" strokeWidth="2.2" strokeLinecap="round" />
            {/* sparkles */}
            <path d="M14 16l1.6 4 4 1.6-4 1.6-1.6 4-1.6-4-4-1.6 4-1.6Z" fill="rgba(78,203,106,0.95)" />
            <path d="M82 10l1.2 3 3 1.2-3 1.2-1.2 3-1.2-3-3-1.2 3-1.2Z" fill="rgba(255,255,255,0.85)" />
          </svg>
        </span>
      </button>

      {/* balance slab — the reference hero card: label, giant figure, delta,
          white Deposit pill + circular withdraw orb */}
      <section className="balance-slab">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="t-sub">Total Balance</span>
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
            >
              {privacy ? (
                MASK
              ) : (
                (() => {
                  const s = currency === 'usd' ? fmtUsd(totalSol * solPrice) : fmtSol(totalSol);
                  const dot = s.indexOf('.');
                  if (dot < 0) return s;
                  // reference grammar: whole part bright, decimals dimmed + smaller
                  return (
                    <>
                      {s.slice(0, dot)}
                      <span className="text-2" style={{ fontSize: '0.62em', fontWeight: 700 }}>
                        {s.slice(dot)}
                      </span>
                    </>
                  );
                })()
              )}
            </span>
          </button>
          <span data-testid="delta-24h" style={{ fontSize: 13, fontWeight: 600, marginTop: 4, display: 'block' }}>
            <span className={delta24 >= 0 ? 'pnl-pos' : 'pnl-neg'}>
              {privacy ? MASK : fmtSol(delta24, { sign: true })}
            </span>
            <span className="text-2"> 24h</span>
          </span>
        </div>
        <div className="flex" style={{ gap: 10 }}>
          <div className="balance-subtile">
            <span className="t-label">Strategy Bal.</span>
            <span className="t-metric" style={{ fontSize: 15, fontWeight: 700 }} data-testid="strategy-bal">
              {privacy ? MASK : currency === 'usd' ? fmtUsd(strategySol * solPrice) : fmtSol(strategySol)}
            </span>
          </div>
          <div className="balance-subtile">
            <span className="t-label">Available</span>
            <span className="t-metric" style={{ fontSize: 15, fontWeight: 700 }} data-testid="available-bal">
              {privacy ? MASK : currency === 'usd' ? fmtUsd(availableSol * solPrice) : fmtSol(availableSol)}
            </span>
          </div>
        </div>
        <div className="flex items-center" style={{ gap: 10 }}>
          <button
            type="button"
            className="btn-deposit"
            data-testid="fund"
            onClick={() => onOpenSheet({ kind: 'deposit' })}
          >
            Deposit
          </button>
          <button
            type="button"
            className="orb-dark"
            aria-label="Withdraw"
            onClick={() => onOpenSheet({ kind: 'withdraw' })}
          >
            {Icons.withdraw(20)}
          </button>
        </div>
      </section>

      {/* funded but not copying yet → the one next step, spelled out */}
      {!guest && vault.exists && !hasAllocations && onGoStrategies && (
        <button
          type="button"
          className="card flex items-center justify-between gap-3"
          style={{ padding: '13px 15px', textAlign: 'left' }}
          data-testid="activate-copy-cta"
          onClick={onGoStrategies}
        >
          <span>
            <span className="t-card block">Activate copy-trading</span>
            <span className="t-label block" style={{ marginTop: 2 }}>
              Your vault is funded — pick a strategy to start copying
            </span>
          </span>
          <span className="pill" style={{ color: 'var(--accent)', flexShrink: 0 }}>
            Choose →
          </span>
        </button>
      )}

      {/* leader strategies — the protagonists */}
      <section className="flex flex-col" style={{ gap: 'var(--gap)' }}>
        <div>
          <h2 className="t-section">Strategies</h2>
          <p className="t-sub" style={{ marginTop: 2 }}>
            Live strategies copied to your vault in real time
          </p>
        </div>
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

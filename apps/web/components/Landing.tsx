'use client';

// Landing — immersive proof-first hero. Everything shown is LIVE data from
// /strategies ("published live, not claimed" — §6.7 ethos): the equity curve,
// ROI, win rate and median match latency belong to the top strategy right now.
// Feature leads kept verbatim from §6.7; fee line §1.4 verbatim.

import { useMemo } from 'react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { connectWallet } from '@/lib/connectWallet';
import { FEE_DISCLOSURE } from '@rexfun/shared';
import { getStrategies } from '@/lib/api';
import { useApi } from '@/lib/useApi';
import { fmtPct } from '@/lib/format';
import { AreaChart, Brand, Icons, RexMark, Skeleton } from './ui';

const FEATURES: { lead: string; icon: (s?: number) => React.ReactNode }[] = [
  { lead: 'Copy, exactly', icon: Icons.copy },
  { lead: 'Millisecond matching', icon: Icons.zap },
  { lead: 'Non-custodial', icon: Icons.lock },
  { lead: 'Performance-only', icon: Icons.diamond },
];

// NEXT_PUBLIC_LANDING_ONLY=1 (deployed marketing domain) hides every entry
// into the app: landing only, no wallet connect.
const LANDING_ONLY = process.env.NEXT_PUBLIC_LANDING_ONLY === '1';

export default function Landing() {
  const { setVisible } = useWalletModal();
  const strategies = useApi('strategies', getStrategies, 30_000);

  // best live strategy carries the hero chart
  const best = useMemo(() => {
    const xs = strategies.data ?? [];
    return xs.length ? [...xs].sort((a, b) => b.roi7d - a.roi7d)[0] : null;
  }, [strategies.data]);

  const medianMs = useMemo(() => {
    const ms = (best?.lastTrades ?? []).map((t) => t.matchedMs).sort((a, b) => a - b);
    return ms.length ? ms[Math.floor(ms.length / 2)] : null;
  }, [best]);

  const winRate = best ? (best.winRate <= 1 ? best.winRate * 100 : best.winRate) : 0;

  return (
    <main className="app-frame stagger flex min-h-dvh flex-col pt-6">
      <header className="flex items-center justify-between py-2">
        <Brand size={22} />
        <span className="pill">Devnet</span>
      </header>

      <section className="hero mt-6">
        <div className="hero-halo" aria-hidden="true" />
        <h1 className="hero-h1">
          Smart wallet.
          <br />
          <span style={{ color: 'var(--accent)' }}>Smarter trading.</span>
        </h1>
        {/* the product as a physical object */}
        <div className="vault-card mt-2">
          <div className="flex items-start justify-between">
            <RexMark size={32} />
            <span className="vault-kicker">Quant agentic trading</span>
          </div>
          <div className="flex items-end justify-between">
            <span className="vault-kicker" style={{ fontSize: 12, letterSpacing: '0.14em', opacity: 0.8 }}>
              REX QUANT
            </span>
            <span className="vault-kicker">Solana</span>
          </div>
        </div>
      </section>

      {/* live equity — the product proves itself before a word is read */}
      <section className="card mt-8 flex flex-col gap-3">
        {best ? (
          <>
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-2">
                <span className="t-card">{best.name}</span>
                <span className="pill">Live · 7D</span>
              </span>
              <span className={`t-metric ${best.roi7d >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
                {fmtPct(best.roi7d)}
              </span>
            </div>
            <AreaChart data={best.spark} width={358} height={120} up={best.roi7d >= 0} />
            <div className="mt-1 grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-1">
                <span className={`stat-num ${best.roi7d >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
                  {fmtPct(best.roi7d)}
                </span>
                <span className="stat-label">ROI · 7D</span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="stat-num">{winRate.toFixed(0)}%</span>
                <span className="stat-label">Win rate</span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="stat-num">{medianMs != null ? `${medianMs}` : '—'}<span style={{ fontSize: 14, fontWeight: 600 }}> ms</span></span>
                <span className="stat-label">Match · median</span>
              </div>
            </div>
          </>
        ) : strategies.error ? (
          // API unreachable — degrade honestly, never shimmer forever
          <>
            <div className="flex items-center justify-between">
              <span className="t-card">Live equity</span>
              <span className="pill">Reconnecting…</span>
            </div>
            <AreaChart data={[0, 0]} width={358} height={120} pnl={false} />
            <div className="mt-1 grid grid-cols-3 gap-2">
              {['ROI · 7D', 'Win rate', 'Match · median'].map((l) => (
                <div key={l} className="flex flex-col gap-1">
                  <span className="stat-num text-2">—</span>
                  <span className="stat-label">{l}</span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-5 w-16" />
            </div>
            <Skeleton className="h-28 w-full" />
            <div className="grid grid-cols-3 gap-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </>
        )}
      </section>

      {/* features — icon + lead, zero prose */}
      <section className="mt-3 grid grid-cols-2 gap-2">
        {FEATURES.map((f) => (
          <div key={f.lead} className="feature-chip">
            <span className="icon-lens" style={{ width: 32, height: 32 }}>{f.icon(16)}</span>
            <span className="t-pill text-1" style={{ fontSize: 12, fontWeight: 600 }}>
              {f.lead}
            </span>
          </div>
        ))}
      </section>

      <div className="mt-auto pb-6 pt-8">
        <p className="t-label mb-3 text-center" style={{ fontSize: 11 }}>
          {FEE_DISCLOSURE}
        </p>
        {LANDING_ONLY ? (
          <p className="t-card text-center" data-testid="coming-soon">
            Launching soon
          </p>
        ) : (
          <button type="button" className="btn" onClick={() => connectWallet(setVisible)} data-testid="connect">
            Connect wallet
          </button>
        )}
        <p className="t-label mt-4 text-center">On-chain by Solana</p>
      </div>
    </main>
  );
}

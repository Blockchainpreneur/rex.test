'use client';

// Onboarding — PRD §6.6, 4 taps: connect (done upstream) → deposit chip
// 1/5/10/Max (one signature incl. init_vault) → strategy list (7D · Win rate ·
// Risk; last 5 completed trades under each card) → allocate + toggle ON, fee
// line §1.4 above the toggle. Empty states instruct, never mood.

import { useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { StrategyPublic, VaultPublic } from '@rexfun/shared';
import { FEE_DISCLOSURE } from '@rexfun/shared';
import { fmtClock, fmtPct, fmtSol } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import { DepositBody } from './DepositSheet';
import { RISK_LABELS } from './StrategyCard';
import { CardSkeleton, Toggle } from './ui';

const MIN_ALLOC_SOL = 0.25;
const STEP_SOL = 0.25;

export default function Onboarding({
  owner,
  strategies,
  vault,
  refresh,
  onDone,
}: {
  owner: string;
  strategies: StrategyPublic[];
  vault: VaultPublic;
  refresh: () => Promise<void>;
  onDone: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [step, setStep] = useState<'deposit' | 'allocate'>('deposit');
  const [selected, setSelected] = useState<number | null>(null);
  const [amount, setAmount] = useState(MIN_ALLOC_SOL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const maxAllocSol = Math.max(MIN_ALLOC_SOL, vault.freeSol);

  const subscribe = async (sid: number) => {
    if (busy || !wallet.signTransaction) return;
    setBusy(true);
    setError(null);
    try {
      await prepareSignSend(connection, wallet as never, 'subscribe', owner, {
        sid,
        lamports: Math.round(amount * 1e9),
      });
      await refresh();
      onDone();
    } catch {
      setError('Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="app-frame flex min-h-dvh flex-col pt-6" data-testid="onboarding">
      <header className="flex items-center justify-between py-2">
        <span className="t-card">Rex.fun</span>
      </header>

      {step === 'deposit' && (
        <section className="mt-8 flex flex-col gap-4">
          <h1 className="t-section">Deposit SOL to start copying</h1>
          <DepositBody
            owner={owner}
            onDone={() => {
              void refresh();
              setStep('allocate');
            }}
          />
        </section>
      )}

      {step === 'allocate' && (
        <section className="mt-8 flex flex-col gap-4 pb-8">
          <h1 className="t-section">Pick a strategy</h1>
          {strategies.length === 0 && <CardSkeleton />}
          {strategies.map((s) => {
            const winRate = s.winRate <= 1 ? s.winRate * 100 : s.winRate;
            const isSel = selected === s.id;
            return (
              <div key={s.id} className="card flex flex-col gap-3" data-testid={`onboard-strategy-${s.id}`}>
                <div className="flex items-center justify-between gap-3">
                  <span className="t-card truncate">{s.name}</span>
                  <span className="pill">Spot</span>
                </div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="t-label">ROI (7D)</span>
                    <span className={`t-metric ${s.roi7d >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>{fmtPct(s.roi7d)}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="t-label">Win rate</span>
                    <span className="t-metric">{winRate.toFixed(0)}%</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="t-label">Risk</span>
                    <span className="t-metric">{RISK_LABELS[s.riskBand]}</span>
                  </div>
                </div>

                {/* last 5 completed trades stream under each card (§6.6) */}
                <div className="flex flex-col gap-1">
                  {s.lastTrades.slice(0, 5).map((t) => (
                    <div key={t.id} className="flex items-center justify-between">
                      <span className="t-label">${t.symbol}</span>
                      <span className="t-label">{fmtClock(t.exitTs)}</span>
                      <span className={`t-label ${t.pnlPct >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>{fmtPct(t.pnlPct)}</span>
                    </div>
                  ))}
                  {s.lastTrades.length === 0 && <span className="t-label">No completed trades yet</span>}
                </div>

                {/* fee line §1.4 verbatim, above the toggle */}
                <p className="t-label" data-testid="fee-line">
                  {FEE_DISCLOSURE}
                </p>
                <div className="flex items-center justify-between">
                  <span className="t-metric">Copy this strategy</span>
                  <Toggle
                    checked={isSel}
                    onChange={(next) => setSelected(next ? s.id : null)}
                    label={`Copy ${s.name}`}
                    disabled={!s.accepting || busy}
                  />
                </div>

                {isSel && (
                  <div className="flex flex-col gap-3">
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        className="chip"
                        aria-label="Decrease allocation"
                        disabled={amount <= MIN_ALLOC_SOL}
                        onClick={() => setAmount((a) => Math.max(MIN_ALLOC_SOL, Math.round((a - STEP_SOL) * 100) / 100))}
                      >
                        −
                      </button>
                      <span className="t-balance" style={{ fontSize: 24 }}>{fmtSol(amount)}</span>
                      <button
                        type="button"
                        className="chip"
                        aria-label="Increase allocation"
                        disabled={amount >= maxAllocSol}
                        onClick={() => setAmount((a) => Math.min(maxAllocSol, Math.round((a + STEP_SOL) * 100) / 100))}
                      >
                        +
                      </button>
                    </div>
                    {error && <p className="t-label pnl-neg">{error}</p>}
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || !wallet.signTransaction}
                      data-testid="onboard-subscribe"
                      onClick={() => void subscribe(s.id)}
                    >
                      Start copying
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          <button type="button" className="t-label py-2 text-center" onClick={onDone}>
            I&apos;ll choose later
          </button>
        </section>
      )}
    </main>
  );
}

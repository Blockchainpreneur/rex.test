'use client';

// Landing — PRD §6.7, reference left panel 1:1. Rows verbatim.

import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { FEE_DISCLOSURE } from '@rexfun/shared';

const ROWS: { lead: string; body: string }[] = [
  {
    lead: 'Copy, exactly',
    body: 'same token, same side, same second, sized to your allocation',
  },
  {
    lead: 'Millisecond matching',
    body: 'median match time published live, not claimed',
  },
  {
    lead: 'Non-custodial',
    body: 'only you can withdraw; the engine can trade your vault, never empty it',
  },
  {
    lead: 'Performance-only pricing',
    body: FEE_DISCLOSURE,
  },
];

// NEXT_PUBLIC_LANDING_ONLY=1 (deployed marketing domain) hides every entry
// into the app: landing rows only, no wallet connect.
const LANDING_ONLY = process.env.NEXT_PUBLIC_LANDING_ONLY === '1';

export default function Landing() {
  const { setVisible } = useWalletModal();

  return (
    <main className="app-frame stagger flex min-h-dvh flex-col pt-6">
      <header className="flex items-center justify-between py-2">
        <span className="t-card">Rex.fun</span>
      </header>

      <section className="mt-14">
        <h1 className="t-balance" style={{ fontSize: 36 }}>
          Smart wallet.{' '}
          <span style={{ color: 'var(--accent)' }}>Smarter trading.</span>
        </h1>
      </section>

      <section className="mt-10 flex flex-col" style={{ gap: 'var(--gap)' }}>
        {ROWS.map((r) => (
          <div key={r.lead} className="card flex flex-col gap-1">
            <span className="t-card">{r.lead}</span>
            <span className="t-label" style={{ fontSize: 13 }}>
              {r.body}
            </span>
          </div>
        ))}
      </section>

      <div className="mt-auto pb-6 pt-10">
        {LANDING_ONLY ? (
          <p className="t-card text-center" data-testid="coming-soon">
            Launching soon
          </p>
        ) : (
          <button type="button" className="btn" onClick={() => setVisible(true)} data-testid="connect">
            Connect wallet
          </button>
        )}
        <p className="t-label mt-4 text-center">On-chain by Solana</p>
      </div>
    </main>
  );
}

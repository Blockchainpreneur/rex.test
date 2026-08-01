'use client';

// Landing — PRD §6.7: rows verbatim, h1 with accent second clause, trust strip.
// Presentation: liquid-glass hero — REX mark with brand halo, glass rows with
// icon lenses, floating CTA.

import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { FEE_DISCLOSURE } from '@rexfun/shared';
import { Brand, Icons, RexMark } from './ui';

const ROWS: { lead: string; body: string; icon: (s?: number) => React.ReactNode }[] = [
  {
    lead: 'Copy, exactly',
    body: 'same token, same side, same second, sized to your allocation',
    icon: Icons.copy,
  },
  {
    lead: 'Millisecond matching',
    body: 'median match time published live, not claimed',
    icon: Icons.zap,
  },
  {
    lead: 'Non-custodial',
    body: 'only you can withdraw; the engine can trade your vault, never empty it',
    icon: Icons.lock,
  },
  {
    lead: 'Performance-only pricing',
    body: FEE_DISCLOSURE,
    icon: Icons.diamond,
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
        <Brand size={22} />
      </header>

      <section className="hero mt-12">
        <div className="hero-halo" aria-hidden="true" />
        <RexMark size={64} />
        <div>
          <p className="hero-kicker mb-3">Quant agentic trading</p>
          <h1 className="hero-h1">
            Smart wallet.
            <br />
            <span style={{ color: 'var(--accent)' }}>Smarter trading.</span>
          </h1>
        </div>
      </section>

      <section className="mt-10 flex flex-col" style={{ gap: 'var(--gap)' }}>
        {ROWS.map((r) => (
          <div key={r.lead} className="card flex items-start gap-3">
            <span className="icon-lens">{r.icon(18)}</span>
            <span className="flex flex-col gap-1">
              <span className="t-card">{r.lead}</span>
              <span className="t-label" style={{ fontSize: 13, lineHeight: 1.45 }}>
                {r.body}
              </span>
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

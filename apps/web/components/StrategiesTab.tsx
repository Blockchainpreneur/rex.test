'use client';

// Strategies tab — full list, subscribed first (§6.1 tabs).

import type { StrategyPublic, TradePublic, VaultPublic } from '@rexfun/shared';
import { CardSkeleton } from './ui';
import StrategyCard from './StrategyCard';

export default function StrategiesTab({
  vault,
  strategies,
  trades,
  onOpenStrategy,
  onChanged,
}: {
  owner: string;
  vault: VaultPublic;
  strategies: StrategyPublic[] | undefined;
  trades: TradePublic[];
  onOpenStrategy: (sid: number) => void;
  onChanged: () => void;
}) {
  const subscribedIds = new Set(Object.keys(vault.allocBySid).map(Number));
  const sorted = [...(strategies ?? [])].sort(
    (a, b) => Number(subscribedIds.has(b.id)) - Number(subscribedIds.has(a.id)),
  );

  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Strategies</h1>
      </header>
      {strategies === undefined && (
        <>
          <CardSkeleton />
          <CardSkeleton />
        </>
      )}
      {strategies !== undefined && sorted.length === 0 && (
        <div className="card">
          <p className="t-label">Strategies are being onboarded — check back shortly</p>
        </div>
      )}
      {sorted.map((s) => (
        <StrategyCard
          key={s.id}
          strategy={s}
          trades={trades}
          subscribed={subscribedIds.has(s.id)}
          onOpen={() => onOpenStrategy(s.id)}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

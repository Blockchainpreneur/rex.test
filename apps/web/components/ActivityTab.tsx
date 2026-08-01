'use client';

// Activity / History — completed round-trips only (§6.3). Zero rows for open
// positions, REX conversions, REX unwinds — enforced at the API layer (S9),
// this component simply renders TradePublic.

import type { TradePublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import { fmtClock, fmtDuration, fmtPct, fmtSol, MASK, solscanTxUrl } from '@/lib/format';
import { CardSkeleton, Icons } from './ui';

/** One completed round-trip. Slam-in 180 ms; the latency figure is the ONLY
 *  element allowed to animate for attention (§6.3, `matched-ms`). */
export function TradeCard({ trade, onShare }: { trade: TradePublic; onShare: (t: TradePublic) => void }) {
  const { privacy } = useSettings();
  return (
    <div className="card slam-in flex flex-col gap-3" data-testid="trade-card">
      <div className="flex items-center gap-3">
        <div className="avatar" aria-hidden="true">
          {trade.symbol.slice(0, 3).toUpperCase()}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="t-card truncate">
            ${trade.symbol} <span className="t-label">via {trade.strategyName}</span>
          </span>
          <span className="t-label">
            {fmtClock(trade.entryTs)} → {fmtClock(trade.exitTs)} · {fmtDuration(trade.durationS)}
          </span>
        </div>
        <div className="flex flex-col items-end gap-0.5">
          <span className={`t-metric ${trade.pnlPct >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
            {fmtPct(trade.pnlPct, { masked: privacy })}
          </span>
          <span className="t-label">{privacy ? MASK : fmtSol(trade.sizeSol)}</span>
          <span className="matched-ms">matched {trade.matchedMs} ms</span>
        </div>
      </div>
      <div className="flex items-center gap-4">
        <a
          className="t-label flex items-center gap-1"
          href={solscanTxUrl(trade.sigExit)}
          target="_blank"
          rel="noreferrer"
        >
          Solscan {Icons.external(12)}
        </a>
        <button
          type="button"
          className="t-label flex items-center gap-1"
          onClick={() => onShare(trade)}
        >
          Share {Icons.share(12)}
        </button>
      </div>
    </div>
  );
}

export default function ActivityTab({
  trades,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  onShare,
}: {
  trades: TradePublic[];
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onShare: (t: TradePublic) => void;
}) {
  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Activity</h1>
      </header>
      {loading && (
        <>
          <CardSkeleton />
          <CardSkeleton />
        </>
      )}
      {!loading && trades.length === 0 && (
        <div className="card">
          <p className="t-label">Completed trades appear here once your first copy closes</p>
        </div>
      )}
      {trades.map((t) => (
        <TradeCard key={t.id} trade={t} onShare={onShare} />
      ))}
      {hasMore && (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={loadingMore}
          onClick={onLoadMore}
        >
          {loadingMore ? 'Loading' : 'Load more'}
        </button>
      )}
    </div>
  );
}

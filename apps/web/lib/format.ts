// Formatting — lamports → SOL/USD, tabular-nums rendering. Privacy mask applied here
// so masking is app-wide by construction.

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const MASK = '••••';

export function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

export function fmtSol(sol: number, opts?: { masked?: boolean; dp?: number; sign?: boolean }): string {
  if (opts?.masked) return MASK;
  const dp = opts?.dp ?? (Math.abs(sol) >= 100 ? 2 : 3);
  const s = sol.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  const signed = opts?.sign && sol > 0 ? `+${s}` : s;
  return `${signed} SOL`;
}

export function fmtUsd(usd: number, opts?: { masked?: boolean; sign?: boolean }): string {
  if (opts?.masked) return MASK;
  const abs = Math.abs(usd);
  const s = abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = usd < 0 ? '-' : opts?.sign && usd > 0 ? '+' : '';
  return `${sign}$${s}`;
}

/** $REX token quantity — compact, adaptive precision (dust stays visible, big
 *  balances stay legible). Never masks here; the caller applies the privacy mask. */
export function fmtRex(amount: number): string {
  const abs = Math.abs(amount);
  if (abs === 0) return '0';
  if (abs >= 1_000_000) return `${(amount / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 2 })}M`;
  const dp = abs >= 1000 ? 0 : abs >= 1 ? 2 : 4;
  return amount.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dp });
}

export function fmtPct(pct: number, opts?: { masked?: boolean }): string {
  if (opts?.masked) return MASK;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function fmtClock(tsSeconds: number): string {
  const dt = new Date(tsSeconds * 1000);
  return dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function shortAddr(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

/** Median of a list (client-side median matched-ms — API exposes per-trade only). */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

interface RealizedLike {
  exitTs: number;
  sizeSol: number;
  pnlPct: number;
  strategyName: string;
}

/** Realized PnL of one completed trade in SOL (size × pct — realized only, §6.1). */
export function tradePnlSol(t: RealizedLike): number {
  return (t.sizeSol * t.pnlPct) / 100;
}

/** Cumulative realized equity series — discrete steps at trade close (§6.1). */
export function realizedSeries(
  trades: RealizedLike[],
  strategyName?: string,
  sinceTs?: number,
): number[] {
  const xs = trades
    .filter((t) => (!strategyName || t.strategyName === strategyName) && (!sinceTs || t.exitTs >= sinceTs))
    .sort((a, b) => a.exitTs - b.exitTs);
  let acc = 0;
  const series = xs.map((t) => (acc += tradePnlSol(t)));
  return series.length >= 2 ? series : [0, ...series];
}

/** Sum of realized PnL (SOL) since a timestamp — the 24h Δ (§6.1, realized only). */
export function realizedDelta(trades: RealizedLike[], sinceTs: number): number {
  return trades.filter((t) => t.exitTs >= sinceTs).reduce((acc, t) => acc + tradePnlSol(t), 0);
}

export function solscanTxUrl(sig: string): string {
  const network = process.env.NEXT_PUBLIC_NETWORK ?? 'devnet';
  return network === 'mainnet' ? `https://solscan.io/tx/${sig}` : `https://solscan.io/tx/${sig}?cluster=devnet`;
}

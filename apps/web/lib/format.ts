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

export function solscanTxUrl(sig: string): string {
  const network = process.env.NEXT_PUBLIC_NETWORK ?? 'devnet';
  return network === 'mainnet' ? `https://solscan.io/tx/${sig}` : `https://solscan.io/tx/${sig}?cluster=devnet`;
}

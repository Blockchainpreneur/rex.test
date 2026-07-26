'use client';

// Daily share image — PRD §6.5, exact algorithm.
// Pure decision logic is exported for unit tests; canvas/side-effect code is
// isolated so the once-per-day gate is provable without a browser.

import QRCode from 'qrcode';
import type { TradePublic } from '@rexfun/shared';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function shareKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `rex_share_${y}${m}${d}`;
}

/** Best completed trade today with pnl_pct > 0, else null. */
export function pickBestTradeToday(trades: TradePublic[], now: Date): TradePublic | null {
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  let best: TradePublic | null = null;
  for (const t of trades) {
    if (t.exitTs < dayStart || t.pnlPct <= 0) continue;
    if (!best || t.pnlPct > best.pnlPct) best = t;
  }
  return best;
}

/**
 * Once-per-day gate (§6.5): fires only when the setting is on, the key for today
 * is absent, and ≥1 completed trade today has pnl_pct > 0. Sets the key when it
 * fires — callers must treat a non-null return as "the card fired".
 */
export function shouldFireShare(opts: {
  now: Date;
  storage: StorageLike;
  trades: TradePublic[];
  enabled: boolean;
}): TradePublic | null {
  const { now, storage, trades, enabled } = opts;
  if (!enabled) return null;
  const key = shareKey(now);
  if (storage.getItem(key)) return null;
  const best = pickBestTradeToday(trades, now);
  if (!best) return null;
  storage.setItem(key, '1');
  return best;
}

/** canvas 1080×1920 dark: wordmark · "+X% today" · strategy name · QR(referral URL) · url.
 *  Percent only, never size (§6.5). */
export async function renderShareCanvas(
  trade: TradePublic,
  referralUrl: string,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1920;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');

  // dark card
  ctx.fillStyle = '#0A0A0A';
  ctx.fillRect(0, 0, 1080, 1920);

  ctx.textAlign = 'center';

  // wordmark
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 72px Inter, sans-serif';
  ctx.fillText('Rex.fun', 540, 280);

  // "+X% today"
  ctx.fillStyle = '#22C55E';
  ctx.font = '700 168px Inter, sans-serif';
  ctx.fillText(`+${trade.pnlPct.toFixed(1)}% today`, 540, 880);

  // strategy name
  ctx.fillStyle = '#8A8A90';
  ctx.font = '600 56px Inter, sans-serif';
  ctx.fillText(trade.strategyName, 540, 1000);

  // QR of the referral URL
  const qr = document.createElement('canvas');
  await QRCode.toCanvas(qr, referralUrl, { width: 360, margin: 1, color: { dark: '#000000', light: '#FFFFFF' } });
  ctx.fillStyle = '#FFFFFF';
  const qx = 540 - 200;
  ctx.beginPath();
  ctx.roundRect(qx, 1240, 400, 400, 24);
  ctx.fill();
  ctx.drawImage(qr, 540 - 180, 1260, 360, 360);

  // url
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '600 48px Inter, sans-serif';
  ctx.fillText(referralUrl.replace(/^https?:\/\//, ''), 540, 1760);

  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
  );
}

/**
 * Delivery chain (§6.5, iOS-safe, same gesture): navigator.share({files}) →
 * <a download>.click() → modal long-press-save via onModal(dataUrl).
 */
export async function deliverShareImage(
  canvas: HTMLCanvasElement,
  onModal: (dataUrl: string) => void,
): Promise<void> {
  const blob = await canvasToBlob(canvas);
  const file = new File([blob], 'rex-daily.png', { type: 'image/png' });

  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [file] }))) {
    try {
      await nav.share({ files: [file] });
      return;
    } catch {
      // fall through the chain
    }
  }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rex-daily.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return;
  } catch {
    // fall through
  }
  onModal(canvas.toDataURL('image/png'));
}

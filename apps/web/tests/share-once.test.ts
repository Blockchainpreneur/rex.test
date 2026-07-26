// §6.5 once-per-day gate — pure logic, provable without a browser (S8 support).

import { describe, expect, it } from 'vitest';
import type { TradePublic } from '@rexfun/shared';
import { pickBestTradeToday, shareKey, shouldFireShare, type StorageLike } from '../lib/share';

function mem(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
  };
}

const NOW = new Date(2026, 6, 26, 14, 30); // local 2026-07-26 14:30
const DAY_START = new Date(2026, 6, 26).getTime() / 1000;

function trade(over: Partial<TradePublic> = {}): TradePublic {
  return {
    id: 1,
    mint: 'Mint111',
    symbol: 'WIF',
    strategyName: 'Momentum',
    entryTs: DAY_START + 3600,
    exitTs: DAY_START + 7200,
    durationS: 3600,
    pnlPct: 31.2,
    sizeSol: 0.5,
    matchedMs: 412,
    sigEntry: 'sigE',
    sigExit: 'sigX',
    ...over,
  };
}

describe('shareKey', () => {
  it('is rex_share_YYYYMMDD', () => {
    expect(shareKey(NOW)).toBe('rex_share_20260726');
    expect(shareKey(new Date(2026, 0, 5))).toBe('rex_share_20260105');
  });
});

describe('pickBestTradeToday', () => {
  it('picks the highest positive pnl of today', () => {
    const best = pickBestTradeToday(
      [trade({ id: 1, pnlPct: 5 }), trade({ id: 2, pnlPct: 40 }), trade({ id: 3, pnlPct: 12 })],
      NOW,
    );
    expect(best?.id).toBe(2);
  });

  it('ignores losses and yesterday', () => {
    expect(
      pickBestTradeToday(
        [trade({ pnlPct: -3 }), trade({ pnlPct: 10, exitTs: DAY_START - 100 })],
        NOW,
      ),
    ).toBeNull();
  });
});

describe('shouldFireShare — fires once per day', () => {
  it('fires when enabled, key absent, positive trade today — and sets the key', () => {
    const storage = mem();
    const fired = shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true });
    expect(fired?.id).toBe(1);
    expect(storage.getItem('rex_share_20260726')).toBe('1');
  });

  it('does NOT fire a second time the same day', () => {
    const storage = mem();
    shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true });
    const second = shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true });
    expect(second).toBeNull();
  });

  it('fires again on the NEXT day', () => {
    const storage = mem();
    shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true });
    const tomorrow = new Date(2026, 6, 27, 9, 0);
    const tomorrowTrade = trade({ id: 9, exitTs: new Date(2026, 6, 27).getTime() / 1000 + 60 });
    const fired = shouldFireShare({ now: tomorrow, storage, trades: [tomorrowTrade], enabled: true });
    expect(fired?.id).toBe(9);
  });

  it('setting OFF blocks the card and does NOT burn the key', () => {
    const storage = mem();
    expect(shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: false })).toBeNull();
    expect(storage.getItem('rex_share_20260726')).toBeNull();
    // re-enabling the same day still fires (key never burned)
    expect(shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true })?.id).toBe(1);
  });

  it('no positive trade today: does not fire, does NOT burn the key', () => {
    const storage = mem();
    expect(shouldFireShare({ now: NOW, storage, trades: [trade({ pnlPct: -2 })], enabled: true })).toBeNull();
    expect(storage.getItem('rex_share_20260726')).toBeNull();
    // a winner closing later the same day still gets its card
    expect(shouldFireShare({ now: NOW, storage, trades: [trade()], enabled: true })?.id).toBe(1);
  });
});

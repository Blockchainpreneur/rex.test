// §2.4b — funding split + Hyperliquid copy engine core. Pins: 50/50 credit
// math, equity-proportional sizing, shared-balance margin gating (increases
// scale down, reduces ALWAYS execute), flip handling, realized PnL, marks,
// and the aggregates-only public shape (no coins, no addresses).
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMirror, creditDelta, HlStore, markPool, type Pos } from '../src/hl/engine.js';
import { FUND_SPLIT_HL, FUND_SPLIT_REX } from '@rexfun/shared';

describe('funding split §2.4b', () => {
  it('splits are 50/50 and sum to the whole deposit', () => {
    expect(FUND_SPLIT_REX).toBe(0.5);
    expect(FUND_SPLIT_HL).toBe(0.5);
    expect(FUND_SPLIT_REX + FUND_SPLIT_HL).toBe(1);
  });

  it('credits half of cumulative net deposits, idempotently', () => {
    expect(creditDelta(1000, 0)).toBe(500); // first credit: 50% of $1000
    expect(creditDelta(1000, 500)).toBe(0); // already credited — nothing
    expect(creditDelta(1400, 500)).toBe(200); // new $400 deposit → +$200
  });

  it('sub-$1 credits wait (mirrors the §2.4 REX minimum)', () => {
    expect(creditDelta(1.5, 0)).toBe(0);
    expect(creditDelta(3, 0.5)).toBe(1);
  });

  it('net withdrawals DEBIT the pool — no phantom USDC survives', () => {
    expect(creditDelta(0, 500)).toBe(-500); // full withdrawal reconciles down
    expect(creditDelta(400, 500)).toBe(-300); // partial: target 200, credited 500
    expect(creditDelta(1000, 500.5)).toBe(0); // sub-$1 hysteresis both ways
  });
});

describe('applyMirror — shared-balance copy core', () => {
  const flat: Pos = { szi: 0, entryPx: 0 };

  it('opens equity-proportional and locks entry notional', () => {
    const r = applyMirror(flat, 2, 100, 1000);
    expect(r.executedSz).toBe(2);
    expect(r.pos).toEqual({ szi: 2, entryPx: 100 });
  });

  it('increases scale down to free margin (shared balance)', () => {
    const r = applyMirror(flat, 10, 100, 300); // wants $1000, only $300 free
    expect(r.executedSz).toBeCloseTo(3);
    expect(r.pos.szi).toBeCloseTo(3);
  });

  it('increase with zero free margin is skipped', () => {
    const r = applyMirror({ szi: 1, entryPx: 100 }, 5, 100, 0);
    expect(r.executedSz).toBe(0);
    expect(r.pos).toEqual({ szi: 1, entryPx: 100 });
  });

  it('averages entry price on stacked increases', () => {
    const a = applyMirror(flat, 1, 100, 10_000);
    const b = applyMirror(a.pos, 1, 200, 10_000);
    expect(b.pos.entryPx).toBeCloseTo(150);
    expect(b.pos.szi).toBe(2);
  });

  it('reduces ALWAYS execute even with zero free margin, realizing PnL', () => {
    const r = applyMirror({ szi: 2, entryPx: 100 }, -2, 130, 0);
    expect(r.executedSz).toBe(-2);
    expect(r.realized).toBeCloseTo(60); // (130−100)×2 long
    expect(r.pos.szi).toBe(0);
  });

  it('short reduce realizes with correct sign', () => {
    const r = applyMirror({ szi: -3, entryPx: 50 }, 3, 40, 0);
    expect(r.realized).toBeCloseTo(30); // short: entry 50 → exit 40 = +10×3
    expect(r.pos.szi).toBe(0);
  });

  it('flip closes fully then opens the remainder with freed margin', () => {
    const r = applyMirror({ szi: 1, entryPx: 100 }, -3, 110, 50);
    expect(r.realized).toBeCloseTo(10); // close the long at +10
    // freed 100 + free 50 = $150 margin → 150/110 ≈ 1.36 short
    expect(r.pos.szi).toBeLessThan(0);
    expect(Math.abs(r.pos.szi)).toBeCloseTo(150 / 110, 5);
    expect(r.pos.entryPx).toBeCloseTo(110);
  });

  it('dust mirrors are skipped', () => {
    const r = applyMirror(flat, 0.000001, 100, 1000);
    expect(r.executedSz).toBe(0);
  });
});

describe('markPool — aggregates only', () => {
  it('marks equity from mids and aggregates per leader', () => {
    const m = markPool(
      1000,
      25,
      [
        { leader_id: 101, coin: 'ETH', szi: 1, entry_px: 100, copies: 3 },
        { leader_id: 101, coin: 'SOL', szi: -2, entry_px: 50, copies: 1 },
        { leader_id: 103, coin: 'BTC', szi: 0.01, entry_px: 40_000, copies: 2 },
      ],
      { ETH: 120, SOL: 45, BTC: 41_000 },
    );
    expect(m.unrealizedUsd).toBeCloseTo(20 + 10 + 10);
    expect(m.equityUsd).toBeCloseTo(1040);
    expect(m.usdcFree).toBeCloseTo(1000 - (100 + 100 + 400));
    expect(m.perLeader.map((l) => l.leaderId)).toEqual([101, 103]);
    const l101 = m.perLeader[0]!;
    expect(l101.openNotionalUsd).toBeCloseTo(200);
    expect(l101.copies).toBe(4);
    // aggregates carry NO coin names
    expect(JSON.stringify(m)).not.toMatch(/ETH|SOL|BTC/);
  });

  it('missing mark carries at entry (zero upnl)', () => {
    const m = markPool(500, 0, [{ leader_id: 102, coin: 'XYZ', szi: 5, entry_px: 10, copies: 1 }], {});
    expect(m.unrealizedUsd).toBe(0);
    expect(m.equityUsd).toBe(500);
  });
});

describe('HlStore — sqlite ledger', () => {
  it('credits pools from vault cum_net_usd and persists position lifecycle', () => {
    const raw = new Database(':memory:');
    raw.exec(
      'CREATE TABLE vaults(owner TEXT PRIMARY KEY, pda TEXT, referrer TEXT, converted_usd REAL DEFAULT 0, cum_net_usd REAL DEFAULT 0, created_at INTEGER)',
    );
    raw.prepare("INSERT INTO vaults(owner, cum_net_usd) VALUES('alice', 1000)").run();
    const store = new HlStore(raw);

    store.creditPools(store.vaultsCumNet());
    expect(store.pool('alice')).toEqual({ usdc: 500, credited_usd: 500, realized_usd: 0 });
    // second pass credits nothing (idempotent)
    store.creditPools(store.vaultsCumNet());
    expect(store.pool('alice')?.usdc).toBe(500);

    // open → shared-balance lock → realize
    store.savePosition('alice', 101, 'ETH', { szi: 1, entryPx: 100 }, 1, 0);
    expect(store.lockedMargin('alice')).toBeCloseTo(100);
    store.savePosition('alice', 101, 'ETH', { szi: 0, entryPx: 0 }, 2, 30);
    expect(store.pool('alice')?.usdc).toBeCloseTo(530);
    expect(store.pool('alice')?.realized_usd).toBeCloseTo(30);
    expect(store.positions('alice')).toHaveLength(0); // flat rows filtered
    raw.close();
  });
});

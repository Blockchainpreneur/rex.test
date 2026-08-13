// S9 leak-tests (PRD §10.6 S9, CLAUDE.md hard rule): no mint-level open-
// position data and no REX data can leave the API — enforced at schema level
// and at source level.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ActivityResponseSchema,
  ReferralsPublicSchema,
  StrategyPublicSchema,
  StreamMsgSchema,
  TradePublicSchema,
  VaultPublicSchema,
} from '../src/schema.js';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

const validTrade = {
  id: 1,
  mint: 'So11111111111111111111111111111111111111112',
  symbol: 'WIF',
  strategyName: 'Momentum',
  entryTs: 1_700_000_000,
  exitTs: 1_700_008_040,
  durationS: 8_040,
  pnlPct: 31.2,
  sizeSol: 0.5,
  matchedMs: 412,
  sigEntry: 'sigE',
  sigExit: 'sigX',
};

const validVault = {
  exists: true,
  owner: 'ownerPk',
  pda: 'pdaPk',
  freeSol: 1.5,
  allocBySid: { '1': 500_000_000 },
  deployedBySid: { '1': 250_000_000 },
  lossCarryBySid: { '1': 0 },
  realizedPnlSol: 0.12,
  totalBalanceLamports: 2_000_000_000,
  withdrawableLamports: 1_500_000_000,
  claimableSol: 0,
  referredBy: false,
};

// Keys that must be unrepresentable in ANY response type.
const OPEN_POSITION_KEYS = ['qty', 'wac', 'openPositions', 'positions'];
const REX_KEYS = ['rex', 'rexAta', 'rexBalance', 'converted_usd'];

describe('S9 schema layer — strict schemas reject injected keys', () => {
  for (const key of [...OPEN_POSITION_KEYS, ...REX_KEYS]) {
    it(`VaultPublic rejects injected "${key}"`, () => {
      expect(() => VaultPublicSchema.parse({ ...validVault, [key]: 1 })).toThrow();
    });

    it(`TradePublic rejects injected "${key}"`, () => {
      expect(() => TradePublicSchema.parse({ ...validTrade, [key]: 1 })).toThrow();
    });

    it(`StreamMsg trade payload rejects injected "${key}"`, () => {
      expect(() =>
        StreamMsgSchema.parse({ type: 'trade', payload: { ...validTrade, [key]: 1 } }),
      ).toThrow();
    });

    it(`StreamMsg balance payload rejects injected "${key}"`, () => {
      expect(() =>
        StreamMsgSchema.parse({
          type: 'balance',
          payload: { totalBalanceLamports: 1, freeSol: 1, [key]: 1 },
        }),
      ).toThrow();
    });

    it(`ReferralsPublic rejects injected "${key}"`, () => {
      expect(() =>
        ReferralsPublicSchema.parse({
          code: 'abcd1234',
          url: 'https://rex.fun/r/abcd1234',
          invited: 0,
          active: 0,
          lifetimeSol: 0,
          claimableSol: 0,
          [key]: 1,
        }),
      ).toThrow();
    });

    it(`StrategyPublic rejects injected "${key}"`, () => {
      expect(() =>
        StrategyPublicSchema.parse({
          id: 1,
          name: 'Momentum',
          riskBand: 0,
          roi7d: 1,
          winRate: 0.6,
          capacityPct: 0.4,
          active: true,
          accepting: true,
          spark: [0, 0.1],
          spark30: [0, 0.1],
          lastTrades: [],
          [key]: 1,
        }),
      ).toThrow();
    });
  }

  it('valid shapes still parse', () => {
    expect(VaultPublicSchema.parse(validVault)).toEqual(validVault);
    expect(TradePublicSchema.parse(validTrade)).toEqual(validTrade);
    expect(
      ActivityResponseSchema.parse({ items: [validTrade], nextCursor: null }).items,
    ).toHaveLength(1);
  });
});

describe('S9 type layer — open rows are unrepresentable', () => {
  it('TradePublic REQUIRES exitTs (no open row representable)', () => {
    const { exitTs: _exitTs, ...open } = validTrade;
    expect(() => TradePublicSchema.parse(open)).toThrow();
  });

  it('TradePublic rejects null exitTs', () => {
    expect(() => TradePublicSchema.parse({ ...validTrade, exitTs: null })).toThrow();
  });
});

describe('S9 source layer — server-only tables never referenced in this service', () => {
  const forbidden = ['positions_mirror', 'rex_conversions'];

  function tsFilesUnder(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...tsFilesUnder(p));
      else if (entry.name.endsWith('.ts')) out.push(p);
    }
    return out;
  }

  const files = tsFilesUnder(SRC_DIR);

  it('scans a non-trivial source tree', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const file of files) {
    it(`${path.relative(SRC_DIR, file)} never mentions server-only tables`, () => {
      const src = readFileSync(file, 'utf8');
      for (const word of forbidden) {
        expect(src.includes(word), `${file} references ${word}`).toBe(false);
      }
    });
  }
});

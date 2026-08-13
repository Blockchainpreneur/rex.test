// M6.7 — ISO epochs, TWAP sampler guards, weekly job idempotency, live
// referral binding over fund.db with the §7.7 funding-source signal.

import { describe, expect, it } from 'vitest';
import { FundLedger, REX_BASE, unitsOf } from '../src/fund/index.js';
import { sharesOf } from '../src/fund/shares.js';
import { withdrawFeeUsd } from '../src/fund/fees.js';
import { PLATFORM_USER_ID } from '../src/fund/types.js';
import { FundStore } from '../src/fund/store.js';
import { TwapSampler, isoWeekId, runWeeklyEpoch, referrerShareUsd, type EpochJobDeps } from '../src/fund/epochJob.js';
import { issueReferralCode, tryBindReferral } from '../src/fund/referralsLive.js';
import { codeCandidate } from '../src/referralCode.js';
import { DepositTracker } from '../src/fund/index.js';

const TOKENS = (n: number) => BigInt(n) * REX_BASE;
const DAY = 86_400_000;

describe('isoWeekId', () => {
  it('matches known ISO-8601 boundaries', () => {
    expect(isoWeekId(Date.UTC(2026, 7, 5))).toBe('2026-W32'); // Wed 2026-08-05
    expect(isoWeekId(Date.UTC(2026, 0, 1))).toBe('2026-W01'); // Thu 2026-01-01
    expect(isoWeekId(Date.UTC(2027, 0, 1))).toBe('2026-W53'); // Fri 2027-01-01 → prior ISO year
    expect(isoWeekId(Date.UTC(2026, 11, 28))).toBe('2026-W53'); // Mon of W53
  });
});

describe('TwapSampler', () => {
  it('averages over the window and refuses thin coverage', () => {
    const store = new FundStore(':memory:');
    const s = new TwapSampler(store);
    const now = 1_000_000_000;
    for (let i = 0; i < 24; i++) s.record('nav', 1 + i * 0.01, now - i * 60 * 60_000);
    const twap = s.twap('nav', DAY, now);
    expect(twap).toBeCloseTo(1 + 0.115, 6); // mean of 1.00..1.23
    expect(() => s.twap('rex_usd', DAY, now)).toThrow(/refusing to crystallize/);
    s.prune(now - 2 * DAY);
  });
});

function epochWorld() {
  const store = new FundStore(':memory:');
  const sampler = new TwapSampler(store);
  const ledger = new FundLedger();
  const now = Date.UTC(2026, 7, 9); // Sunday 2026-08-09
  store.ensureUser('alice', now);
  store.ensureUser('carol', now);
  store.markFunded('alice', now - 8 * DAY); // §7.7.4: invitee past the 7-day hold
  ledger.creditDeposit('alice', 100, 0, 1); // nav-1 lot
  ledger.creditRexUnits('alice', TOKENS(1_000_000), 0.0001236);
  for (let i = 0; i < 24; i++) {
    sampler.record('nav', 2.0, now - i * 60 * 60_000); // nav doubled
    sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
  }
  const bought: number[] = [];
  const deps: EpochJobDeps = {
    ledger,
    store,
    sampler,
    nowMs: () => now,
    referrerOf: (u) => (u === 'alice' ? 'carol' : null),
    batchBuyRexForReferrers: async (usd) => {
      bought.push(usd);
      return TOKENS(1000);
    },
  };
  return { deps, store, ledger, bought, now };
}

describe('runWeeklyEpoch', () => {
  it('crystallizes both streams, records earnings, batches ONE referrer buy, idempotent', async () => {
    const { deps, store, ledger, bought } = epochWorld();
    const r1 = await runWeeklyEpoch(deps);
    expect(r1.ran).toBe(true);
    expect(r1.epochId).toBe('2026-W32');
    expect(r1.entries).toBe(2); // stream A + stream B for alice

    // stream A: profit $100, fee $30, referrer share $5 (5/30 of the fee)
    expect(r1.referrerUsdAggregate).toBeCloseTo(referrerShareUsd(30), 9);
    // §7.5 waterfall: stream-B platform units filled treasury, so the stream-A
    // referrer payout is SERVED FROM TREASURY @ 24h TWAP — no residual buy (the
    // batched buy fires only when treasury can't cover the aggregate).
    expect(bought).toHaveLength(0);
    // carol (referrer) receives $5 @ $0.0002 = 25,000 REX from treasury,
    // credited to her ledger (leaves with her normal withdrawal), NOT dumped.
    expect(unitsOf(ledger.user('carol')) >= TOKENS(25_000)).toBe(true);
    expect(ledger.treasuryUnits < TOKENS(95_500)).toBe(true); // treasury debited to serve it
    expect(ledger.treasuryUnits > 0n).toBe(true); // had inventory to serve from

    // stream B: §7.4 → 114,600 token fee, 19,100 to carol's earnings row
    const rows = store.db
      .prepare("SELECT stream, units_rex FROM referral_earnings WHERE epoch_id='2026-W32' ORDER BY stream")
      .all() as Array<{ stream: string; units_rex: string }>;
    expect(rows).toHaveLength(2);
    expect(BigInt(rows.find((r) => r.stream === 'B')!.units_rex)).toBe(TOKENS(19_100));
    expect(unitsOf(ledger.user('alice'))).toBe(TOKENS(885_400));

    // HWMs advanced + persisted
    const back = store.loadLedger();
    expect(back.user('alice').lots.every((l) => l.hwmNav === 2.0)).toBe(true);

    // second run same week: no-op (no extra buy — treasury covered anyway)
    const r2 = await runWeeklyEpoch(deps);
    expect(r2.ran).toBe(false);
    expect(bought).toHaveLength(0);
  });

  it('§7.5: empty treasury → ONE residual buy, units credited to the referrer', async () => {
    // Only a stream-A profit (deposit + nav rise), NO REX units ⇒ no stream-B
    // ⇒ treasury stays empty ⇒ the residual buy fires for the full $5.
    const store = new FundStore(':memory:');
    const ledger = new FundLedger();
    const sampler = new TwapSampler(store);
    const now = Date.UTC(2026, 7, 9);
    store.ensureUser('alice', now);
    store.ensureUser('carol', now);
    store.markFunded('alice', now - 8 * DAY); // past the 7-day hold
    ledger.creditDeposit('alice', 100, 0, 1); // nav-1 lot, no REX units
    for (let i = 0; i < 24; i++) {
      sampler.record('nav', 2.0, now - i * 60 * 60_000);
      sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
    }
    const bought: number[] = [];
    const r = await runWeeklyEpoch({
      ledger,
      store,
      sampler,
      nowMs: () => now,
      referrerOf: (u) => (u === 'alice' ? 'carol' : null),
      batchBuyRexForReferrers: async (usd) => {
        bought.push(usd);
        return TOKENS(25_000); // pretend $5 bought 25,000 REX
      },
    });
    expect(r.ran).toBe(true);
    expect(bought).toHaveLength(1); // ONE batched buy for the residual
    expect(bought[0]).toBeCloseTo(referrerShareUsd(30), 6); // full $5, empty treasury
    expect(ledger.treasuryUnits).toBe(0n); // nothing dumped into treasury
    expect(unitsOf(ledger.user('carol'))).toBe(TOKENS(25_000)); // credited to referrer
    expect(JSON.parse(store.getKv('ref_paid:2026-W32')!).residualUnits).toBe(TOKENS(25_000).toString());
  });

  it('§7.7.4: invitee within the 7-day hold → stream-A payout is HELD, retried later', async () => {
    const store = new FundStore(':memory:');
    const ledger = new FundLedger();
    const sampler = new TwapSampler(store);
    const now = Date.UTC(2026, 7, 9);
    store.ensureUser('alice', now);
    store.ensureUser('carol', now);
    store.markFunded('alice', now - 2 * DAY); // still inside the 7-day hold
    ledger.creditDeposit('alice', 100, 0, 1);
    for (let i = 0; i < 24; i++) {
      sampler.record('nav', 2.0, now - i * 60 * 60_000);
      sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
    }
    const bought: number[] = [];
    await runWeeklyEpoch({
      ledger, store, sampler,
      nowMs: () => now,
      referrerOf: (u) => (u === 'alice' ? 'carol' : null),
      batchBuyRexForReferrers: async (usd) => { bought.push(usd); return TOKENS(25_000); },
    });
    expect(bought).toHaveLength(0); // held — no buy
    expect(unitsOf(ledger.user('carol'))).toBe(0n); // nothing paid yet
    const row = store.db.prepare("SELECT paid_at_ms FROM referral_earnings WHERE stream='A'").get() as { paid_at_ms: number | null };
    expect(row.paid_at_ms).toBeNull(); // stays unpaid → a later epoch (post-hold) pays it
  });
});

describe('referrals live', () => {
  it('issues codes only after first funding, idempotently', () => {
    const store = new FundStore(':memory:');
    store.ensureUser('alice', 1);
    expect(() => issueReferralCode(store, 'alice', () => new Uint8Array(6))).toThrow(/funding required/);
    store.markFunded('alice', 5);
    const code = issueReferralCode(store, 'alice', () => new Uint8Array([1, 2, 3, 4, 5, 6]));
    expect(code.length).toBeGreaterThan(0);
    expect(issueReferralCode(store, 'alice')).toBe(code); // one for life
  });

  it('binds once, blocks self/shared-funding-source/second binding', () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    store.ensureUser('ref', 1);
    store.ensureUser('bob', 2);
    store.markFunded('ref', 5);
    const code = issueReferralCode(store, 'ref', () => new Uint8Array([9, 9, 9, 9, 9, 9]));

    // bob funded from wallet W1; ref funded from W1 too → abuse signal
    const dep = (user: string, sig: string) =>
      tracker.register({
        userId: user,
        mint: 'So11111111111111111111111111111111111111112',
        amountRaw: 1n,
        txSignature: sig,
        slot: 1,
        blockTimeMs: 1,
      })!;
    store.insertDeposit(dep('ref', 'S_REF'), 'W1');
    store.insertDeposit(dep('bob', 'S_BOB'), 'W1');
    store.markFunded('bob', 6);
    expect(tryBindReferral(store, 'bob', code).verdict).toEqual({
      ok: false,
      reason: 'shared_funding_source',
    });

    // clean invitee binds fine; second attempt is immutable; self is blocked
    store.ensureUser('eve', 3);
    store.insertDeposit(dep('eve', 'S_EVE'), 'W2');
    store.markFunded('eve', 7);
    const ok = tryBindReferral(store, 'eve', code);
    expect(ok.verdict.ok).toBe(true);
    expect(store.getUser('eve')!.referrer_user_id).toBe('ref');
    expect(tryBindReferral(store, 'eve', code).verdict).toEqual({ ok: false, reason: 'immutable' });
    expect(tryBindReferral(store, 'ref', code).verdict).toEqual({ ok: false, reason: 'self' });
    // unfunded invitee cannot bind (trigger is first ACTIVE funding)
    store.ensureUser('newbie', 4);
    expect(tryBindReferral(store, 'newbie', code).verdict).toEqual({ ok: false, reason: 'not_active' });
  });

  // Regression: the invitee shares the code from GET /referrals/:owner (engine
  // namespace = base58(sha256(wallet)) prefix). The fund MUST issue that SAME
  // string so the pending code resolves at binding — else 5% payout stays 0.
  it('fund code == engine code for real wallets → cross-namespace bind resolves', () => {
    const store = new FundStore(':memory:');
    const tracker = new DepositTracker();
    // Two real base58 pubkeys (system program + a token mint — valid, distinct).
    const REFERRER = 'So11111111111111111111111111111111111111112';
    const INVITEE = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    store.ensureUser(REFERRER, 1);
    store.ensureUser(INVITEE, 2);
    store.markFunded(REFERRER, 5);
    const fundCode = issueReferralCode(store, REFERRER);
    // The code the referrer would SHARE (engine-derived, deterministic).
    expect(fundCode).toBe(codeCandidate(REFERRER, 8));

    const dep = (user: string, sig: string, src: string) => {
      store.insertDeposit(
        tracker.register({
          userId: user,
          mint: 'So11111111111111111111111111111111111111112',
          amountRaw: 1n,
          txSignature: sig,
          slot: 1,
          blockTimeMs: 1,
        })!,
        src,
      );
    };
    dep(REFERRER, 'S_REF2', 'WA');
    dep(INVITEE, 'S_INV', 'WB'); // distinct funding source → no abuse block
    store.markFunded(INVITEE, 6);

    // Bind with the ENGINE-derived code the invitee arrived with — resolves.
    const res = tryBindReferral(store, INVITEE, codeCandidate(REFERRER, 8));
    expect(res.verdict.ok).toBe(true);
    expect(store.getUser(INVITEE)!.referrer_user_id).toBe(REFERRER);
  });
});

describe('walletsInteractedOnchain (§7.7.2 scan)', () => {
  const mk = (keysBySig: Record<string, string[]>) => ({
    signaturesFor: async () => Object.keys(keysBySig).map((signature) => ({ signature })),
    parsedTx: async (s: string) => ({
      transaction: { message: { accountKeys: (keysBySig[s] ?? []).map((k) => ({ pubkey: { toBase58: () => k } })) } },
    }),
  });

  it('true when the referrer wallet appears in an invitee tx', async () => {
    const { walletsInteractedOnchain } = await import('../src/fund/referralsLive.js');
    const chain = mk({ sig1: ['X', 'REFERRER'], sig2: ['Y'] });
    expect(await walletsInteractedOnchain(chain, 'INVITEE', 'REFERRER')).toBe(true);
  });

  it('false when there is no overlap', async () => {
    const { walletsInteractedOnchain } = await import('../src/fund/referralsLive.js');
    const chain = mk({ sig1: ['X', 'Z'], sig2: ['Y'] });
    expect(await walletsInteractedOnchain(chain, 'INVITEE', 'REFERRER')).toBe(false);
  });

  it('false (never blocks) when the RPC throws', async () => {
    const { walletsInteractedOnchain } = await import('../src/fund/referralsLive.js');
    const chain = { signaturesFor: async () => { throw new Error('rpc down'); }, parsedTx: async () => null };
    expect(await walletsInteractedOnchain(chain, 'INVITEE', 'REFERRER')).toBe(false);
  });
});

// M6.35 — the epoch stream-A crystallization is a REAL charge (audit BUG-1/2):
// the 30% is collected as platform shares at the ratchet; the referrer's 5% is
// paid from a fee that was actually taken; stream-B referrer rows are PAID.
describe('M6.35 fee collection at epoch', () => {
  it('collects the stream-A 30% as platform shares; the same nav pays NO withdraw fee after', async () => {
    const { deps, ledger } = epochWorld();
    await runWeeklyEpoch(deps);
    // alice: 100 shares @ nav1 → nav 2.0 ⇒ profit $100, fee $30 = 15 shares @ nav2
    const alice = ledger.user('alice');
    expect(sharesOf(alice)).toBeCloseTo(85);
    expect(alice.lots.every((l) => l.hwmNav === 2.0)).toBe(true);
    expect(sharesOf(ledger.user(PLATFORM_USER_ID))).toBeCloseTo(15);
    expect(ledger.totalShares).toBeCloseTo(100); // burn == mint: NAV untouched
    // conservation: platform holds $30 @ nav2 = exactly 30% of the $100 profit,
    // and the ratcheted mark charges NOTHING again at withdraw time.
    expect(withdrawFeeUsd(alice.lots, 2.0)).toBe(0);
  });

  it('pays the stream-B referrer row (charged units move treasury → referrer, row marked paid)', async () => {
    const { deps, store, ledger } = epochWorld();
    await runWeeklyEpoch(deps);
    // B fee 114,600 units → treasury; carol's 5/30 = 19,100 paid to her ledger
    // + stream-A $5 served from treasury @ $0.0002 = 25,000 units.
    expect(unitsOf(ledger.user('carol'))).toBe(TOKENS(44_100));
    expect(ledger.treasuryUnits).toBe(TOKENS(70_500)); // 114,600 − 19,100 − 25,000
    const rows = store.db
      .prepare("SELECT stream, units_rex, paid_at_ms FROM referral_earnings ORDER BY stream")
      .all() as Array<{ stream: string; units_rex: string; paid_at_ms: number | null }>;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.paid_at_ms).not.toBeNull();
    expect(BigInt(rows.find((r) => r.stream === 'B')!.units_rex)).toBe(TOKENS(19_100));
  });

  it('an under-filled residual buy pays NOTHING, parks the bought units, and retries later', async () => {
    const store = new FundStore(':memory:');
    const ledger = new FundLedger();
    const sampler = new TwapSampler(store);
    const now = Date.UTC(2026, 7, 9);
    store.ensureUser('alice', now);
    store.ensureUser('carol', now);
    store.markFunded('alice', now - 8 * DAY);
    ledger.creditDeposit('alice', 100, 0, 1); // no REX units ⇒ empty treasury
    for (let i = 0; i < 24; i++) {
      sampler.record('nav', 2.0, now - i * 60 * 60_000);
      sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
    }
    await runWeeklyEpoch({
      ledger, store, sampler,
      nowMs: () => now,
      referrerOf: (u) => (u === 'alice' ? 'carol' : null),
      batchBuyRexForReferrers: async () => TOKENS(10), // needed ~25,000 — market failed
    });
    expect(unitsOf(ledger.user('carol'))).toBe(0n); // NOT paid at 0 (no confiscation)
    expect(ledger.treasuryUnits).toBe(TOKENS(10)); // what WAS bought is parked (custody holds)
    const row = store.db
      .prepare("SELECT paid_at_ms FROM referral_earnings WHERE stream='A'")
      .get() as { paid_at_ms: number | null };
    expect(row.paid_at_ms).toBeNull(); // retries next epoch
    expect(store.getKv('ref_paid_skip:2026-W32')).toContain('under-filled');
    // M6.37: the parked referrer REX is RESERVED so the same-tick platform sweep
    // and the withdraw waterfall cannot take it (else it is swept to the
    // collector and re-bought next epoch — a double purchase).
    expect(store.parkedReferralAUnits()).toBe(TOKENS(10));
  });

  it('M6.37: a SUCCESSFUL A-payout consumes the parked reserve and resets it to 0', async () => {
    const store = new FundStore(':memory:');
    const ledger = new FundLedger();
    const sampler = new TwapSampler(store);
    const now = Date.UTC(2026, 7, 9);
    store.ensureUser('alice', now);
    store.ensureUser('carol', now);
    store.markFunded('alice', now - 8 * DAY);
    ledger.creditDeposit('alice', 100, 0, 1);
    // A prior under-fill left referrer REX parked in treasury + the reserve set.
    ledger.creditRexUnits('alice', TOKENS(60_000), 0.0002); // give units to move to treasury
    ledger.transferUnits('alice', TOKENS(30_000), 'toTreasury');
    store.setKv('ref_parked_a_units', TOKENS(30_000).toString());
    for (let i = 0; i < 24; i++) {
      sampler.record('nav', 2.0, now - i * 60 * 60_000);
      sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
    }
    await runWeeklyEpoch({
      ledger, store, sampler,
      nowMs: () => now,
      referrerOf: (u) => (u === 'alice' ? 'carol' : null),
      batchBuyRexForReferrers: async () => 0n, // treasury covers it — no buy needed
    });
    // carol paid from the parked treasury units; the reserve is cleared.
    expect(unitsOf(ledger.user('carol'))).toBeGreaterThan(0n);
    expect(store.parkedReferralAUnits()).toBe(0n);
  });

  it('a REX-only fund (totalShares 0, no nav samples) still crystallizes stream B', async () => {
    const store = new FundStore(':memory:');
    const ledger = new FundLedger();
    const sampler = new TwapSampler(store);
    const now = Date.UTC(2026, 7, 9);
    store.ensureUser('alice', now);
    ledger.creditRexUnits('alice', TOKENS(1_000_000), 0.0001);
    for (let i = 0; i < 24; i++) sampler.record('rex_usd', 0.0002, now - i * 60 * 60_000);
    const r = await runWeeklyEpoch({
      ledger, store, sampler,
      nowMs: () => now,
      referrerOf: () => null,
      batchBuyRexForReferrers: async () => 0n,
    });
    expect(r.ran).toBe(true);
    expect(r.platformUnits > 0n).toBe(true); // B fee charged despite missing nav TWAP
  });
});

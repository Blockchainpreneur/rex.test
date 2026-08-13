// PRD-MAINNET §7.6 — weekly crystallization job + the TWAP-24h samplers it
// depends on. Sunday 00:00 UTC, epoch_id = ISO week, idempotent, and
// all-or-nothing: the ledger mutation and the sqlite commit ride the same
// transaction path (commitEpoch), so a crash can never leave half a
// population with advanced HWMs.
//
// Prices fed to crystallization are 24h TWAPs from persisted samples —
// NEVER spot (a 1-minute candle must not crystallize a rise that never
// existed). Samples are recorded by the operator loop on a timer.
import type { FundLedger } from './shares.js';
import { crystallizeEpoch } from './fees.js';
import { REFERRER_UNITS_NUM, FEE_UNITS_DEN, REX_BASE, PERF_RATE } from './types.js';
import type { FundStore } from './store.js';
import { planReferrerPayout, distributeResidual, proRataUnits } from './referralPayout.js';

// ---- TWAP sampling ---------------------------------------------------------

const SAMPLES_SCHEMA = `
CREATE TABLE IF NOT EXISTS twap_samples(
  kind  TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_twap_kind_ts ON twap_samples(kind, ts_ms);
`;

export class TwapSampler {
  constructor(private readonly store: FundStore) {
    store.db.exec(SAMPLES_SCHEMA);
  }

  record(kind: 'nav' | 'rex_usd', value: number, nowMs: number): void {
    if (!Number.isFinite(value) || value < 0) throw new Error(`twap sample: bad ${kind}`);
    this.store.db
      .prepare('INSERT INTO twap_samples(kind, ts_ms, value) VALUES (?, ?, ?)')
      .run(kind, nowMs, value);
  }

  /** Mean over the window; throws when coverage is too thin to be a TWAP
   *  (an epoch must not crystallize off two lonely samples). */
  twap(kind: 'nav' | 'rex_usd', windowMs: number, nowMs: number, minSamples = 12): number {
    const row = this.store.db
      .prepare('SELECT AVG(value) AS avg, COUNT(*) AS n FROM twap_samples WHERE kind = ? AND ts_ms >= ?')
      .get(kind, nowMs - windowMs) as { avg: number | null; n: number };
    if (row.n < minSamples || row.avg == null) {
      throw new Error(`twap(${kind}): only ${row.n} samples in window — refusing to crystallize`);
    }
    return row.avg;
  }

  prune(beforeMs: number): void {
    this.store.db.prepare('DELETE FROM twap_samples WHERE ts_ms < ?').run(beforeMs);
  }
}

// ---- epoch id --------------------------------------------------------------

/** 12-hour epoch id, e.g. 2026-08-11-H0 (00:00–11:59 UTC) / -H1 (12:00–23:59).
 *  The REX-appreciation fee crystallizes+sweeps to the collector every 12h. */
export function halfDayEpochId(nowMs: number): string {
  const d = new Date(nowMs);
  const half = d.getUTCHours() < 12 ? 0 : 1;
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${mm}-${dd}-H${half}`;
}

/** ISO-8601 week id, e.g. 2026-W32 (UTC). */
export function isoWeekId(nowMs: number): string {
  const d = new Date(nowMs);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7; // Mon=0
  target.setUTCDate(target.getUTCDate() - dayNum + 3); // nearest Thursday
  const isoYear = target.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

// ---- the job ---------------------------------------------------------------

export interface EpochJobDeps {
  ledger: FundLedger;
  store: FundStore;
  sampler: TwapSampler;
  nowMs(): number;
  referrerOf(userId: string): string | null;
  /** ONE batched TWAP buy for ALL stream-A referrer USD of the week (§7.5) —
   *  never per-referrer. Returns purchased units credited to the treasury. */
  batchBuyRexForReferrers(aggregateUsd: number): Promise<bigint>;
  /** Epoch id function — defaults to weekly (isoWeekId). The operator injects
   *  `halfDayEpochId` for the §3.5 12h REX-fee crystallization + collector sweep. */
  epochIdFor?: (nowMs: number) => string;
  /** §3.5 — sweep the platform REX cut to FEE_COLLECTOR and debit treasury.
   *  Called AFTER the epoch commits but BEFORE the referrer payout, so referrers
   *  are always served from a treasury that already excludes the platform cut
   *  (never overpaid from platform inventory). A throw here does NOT roll back
   *  the committed epoch — the platform units simply stay in treasury for a
   *  later sweep. Idempotent per epochId. */
  sweepPlatform?: (platformUnits: bigint, epochId: string) => Promise<void>;
}

export interface EpochJobResult {
  epochId: string;
  ran: boolean;
  entries: number;
  referrerUsdAggregate: number;
  /** §3.5 platform REX units accrued this epoch — the caller sweeps these to
   *  FEE_COLLECTOR and debits treasury. 0 when the epoch did not run. */
  platformUnits: bigint;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** §7.7.4 — invitee must HOLD funding this long before the referrer's first
 *  stream-A payout (cuts deposit→withdraw churn abuse). */
export const REFERRAL_HOLD_MS = 7 * DAY_MS;

export async function runWeeklyEpoch(deps: EpochJobDeps): Promise<EpochJobResult> {
  const now = deps.nowMs();
  const epochId = (deps.epochIdFor ?? isoWeekId)(now);
  if (deps.store.epochCompleted(epochId)) {
    return { epochId, ran: false, entries: 0, referrerUsdAggregate: 0, platformUnits: 0n };
  }
  // A REX-only fund (totalShares 0) records no nav samples — stream A has
  // nothing to crystallize there, so a missing nav TWAP must not kill the
  // WHOLE epoch (stream B still crystallizes + sweeps).
  let navTwap: number;
  try {
    navTwap = deps.sampler.twap('nav', DAY_MS, now);
  } catch (e) {
    if (deps.ledger.totalShares === 0) navTwap = 1;
    else throw e;
  }
  const rexTwap = deps.sampler.twap('rex_usd', DAY_MS, now);

  // Snapshot the whole ledger BEFORE any mutation. crystallizeEpoch already
  // rolls back its own apply-phase throws, but commitEpoch (disk) throws
  // AFTER crystallize has advanced HWMs in memory — without this snapshot a
  // failed commit would leave charged marks in memory with nothing on disk,
  // and the next run would see changed=false and confiscate the earnings.
  const snapshot = new Map(
    deps.ledger.userIds().map((id) => {
      const u = deps.ledger.user(id);
      return [id, { lots: u.lots.map((l) => ({ ...l })), unitLots: u.unitLots.map((l) => ({ ...l })) }] as const;
    }),
  );
  const treasuryBefore = deps.ledger.treasuryUnits;
  const totalSharesBefore = deps.ledger.totalShares;
  const restore = (): void => {
    for (const [id, snap] of snapshot) {
      const u = deps.ledger.user(id);
      u.lots = snap.lots;
      u.unitLots = snap.unitLots;
    }
    // Accounts CREATED during the run (e.g. a fresh platform account) have no
    // snapshot entry — reset them to empty or they'd survive the rollback.
    for (const id of deps.ledger.userIds()) {
      if (!snapshot.has(id)) {
        const u = deps.ledger.user(id);
        u.lots = [];
        u.unitLots = [];
      }
    }
    deps.ledger.treasuryUnits = treasuryBefore;
    deps.ledger.totalShares = totalSharesBefore;
  };

  // Compute + apply in memory (rolls back on throw); nothing hits disk yet.
  // Whole-epoch idempotency is the epochs mark, so alreadyCharged is const.
  const res = crystallizeEpoch(deps.ledger, epochId, navTwap, rexTwap, deps.referrerOf, () => false);

  const earnings = res.entries
    .filter((e) => e.referrerUserId != null)
    .map((e) => ({
      referrerUserId: e.referrerUserId!,
      inviteeUserId: e.userId,
      stream: e.stream,
      profitUsd: e.profitUsd,
      // stream B pays in units directly (§7.5); stream A units arrive later
      // via the batched buy — the USD claim is what the row preserves.
      unitsRex: e.stream === 'B' ? e.unitsReferrer : 0n,
    }));

  try {
    deps.store.commitEpoch(epochId, navTwap, rexTwap, now, deps.ledger, earnings);
  } catch (e) {
    restore(); // disk failed → un-advance the in-memory HWMs so nothing is confiscated
    throw e;
  }

  // §3.5 — sweep the platform REX cut to the external collector IMMEDIATELY, and
  // debit treasury, BEFORE the referrer payout below serves from treasury. This
  // guarantees the referrer waterfall never draws on platform inventory. A
  // failure here leaves the units in treasury (swept next epoch) — never a loss.
  if (deps.sweepPlatform && res.platformUnits > 0n) {
    await deps.sweepPlatform(res.platformUnits, epochId);
  }

  // §7.5 + §7.7.4 — stream-A payout, HOLD-GATED. Pays UNPAID stream-A earnings
  // whose invitee has HELD funding ≥7 days (cuts deposit→withdraw abuse). Reads
  // the earnings TABLE, not just this epoch: an earning still inside the 7-day
  // window is paid in a LATER epoch once its invitee clears the hold. Mechanism:
  // treasury-first waterfall @24h-TWAP → ONE batched residual buy → CREDIT each
  // referrer's ledger (never dumped into treasury) → mark each settled row paid.
  const eligible = deps.store.eligibleStreamAEarnings(now - REFERRAL_HOLD_MS);
  const eligibleB = deps.store.eligibleStreamBEarnings(now - REFERRAL_HOLD_MS);
  if ((eligible.length > 0 || eligibleB.length > 0) && rexTwap > 0) {
    // Payout-local snapshot (the epoch above is already committed to disk):
    // a throw or an unfillable residual rolls ONLY the payout transfers back —
    // rows stay unpaid and retry next epoch. Without this, a crash mid-payout
    // leaves credited ledgers with unpaid rows → double pay on the next run.
    const paySnapshot = new Map(
      deps.ledger.userIds().map((id) => {
        const u = deps.ledger.user(id);
        return [id, { lots: u.lots.map((l) => ({ ...l })), unitLots: u.unitLots.map((l) => ({ ...l })) }] as const;
      }),
    );
    const payTreasury = deps.ledger.treasuryUnits;
    const payTotalShares = deps.ledger.totalShares;
    const restorePayout = (): void => {
      for (const [id, snap] of paySnapshot) {
        const u = deps.ledger.user(id);
        u.lots = snap.lots;
        u.unitLots = snap.unitLots;
      }
      // Referrer accounts created BY the payout have no snapshot entry.
      for (const id of deps.ledger.userIds()) {
        if (!paySnapshot.has(id)) {
          const u = deps.ledger.user(id);
          u.lots = [];
          u.unitLots = [];
        }
      }
      deps.ledger.treasuryUnits = payTreasury;
      deps.ledger.totalShares = payTotalShares;
    };
    try {
      const paidRows: Array<{ id: number; units: bigint }> = [];
      let underfilled = false;
      let residualUnitsOut = 0n;
      let fromTreasuryOut = 0n;

      // ---- §7.5-B — pay each stream-B row its EXACT charged units (they were
      // taken from the invitee and sit in treasury, reserved for this).
      let paidBUnits = 0n;
      const reserveB = deps.store.unpaidReferralBUnits();
      for (const e of eligibleB) {
        if (e.unitsRex <= 0n) {
          paidRows.push({ id: e.id, units: 0n }); // dust row — close, never retry
          continue;
        }
        if (e.unitsRex > deps.ledger.treasuryUnits) {
          // Reserve discipline should make this unreachable; never pay short.
          deps.store.setKv(`ref_b_short:${e.id}`, `${e.unitsRex} > treasury ${deps.ledger.treasuryUnits}`);
          continue; // stays unpaid → retries next epoch
        }
        deps.ledger.transferUnits(e.referrerUserId, e.unitsRex, 'toUser', rexTwap);
        paidRows.push({ id: e.id, units: e.unitsRex });
        paidBUnits += e.unitsRex;
      }
      // Unpaid (skipped) B rows remain RESERVED — the A waterfall below must
      // never spend them.
      const reserveRemaining = reserveB - paidBUnits;

      // ---- §7.5-A — treasury-first waterfall @TWAP → ONE batched residual buy.
      if (eligible.length > 0) {
        // referrer owed USD = the 5/30 referrer share of the 30% fee on the
        // invitee profit: profit × PERF_RATE × (5/30).
        const owedUsd = (profit: number) => referrerShareUsd(profit * PERF_RATE);
        const byRef = new Map<string, { rows: Array<{ id: number; profit: number }>; usd: number }>();
        for (const e of eligible) {
          const g = byRef.get(e.referrerUserId) ?? { rows: [], usd: 0 };
          g.rows.push({ id: e.id, profit: e.profitUsd });
          g.usd += owedUsd(e.profitUsd);
          byRef.set(e.referrerUserId, g);
        }
        const claims = [...byRef].map(([referrerUserId, g]) => ({ referrerUserId, profitUsd: g.usd }));
        const availableTreasury =
          deps.ledger.treasuryUnits > reserveRemaining ? deps.ledger.treasuryUnits - reserveRemaining : 0n;
        const plan = planReferrerPayout(claims, availableTreasury, rexTwap, REX_BASE);
        // (1) serve from treasury @ 24h TWAP — debits treasury, credits the referrer.
        for (const [referrerUserId, units] of plan.treasuryPerReferrer) {
          if (units > 0n) deps.ledger.transferUnits(referrerUserId, units, 'toUser', rexTwap);
        }
        // (2) buy ONLY the aggregate residual in a single TWAP (never per-referrer).
        //     A buy that fills < 80% of the owed value must NOT mark rows paid
        //     (that confiscates the earning): whatever WAS bought is real
        //     on-chain REX, so park it in treasury (custody must hold) and let
        //     every row retry next epoch — the waterfall then serves them from
        //     those very units.
        let residualUnits = 0n;
        if (plan.residualUsd > 0.01) {
          // Durable intent BEFORE the on-chain buy: a crash in [buy → commitPayout]
          // otherwise orphans the bought REX off-ledger and re-buys it next epoch.
          // reconcileResidualBuys credits the custody surplus at boot; commitPayout
          // clears this marker atomically once the payout is recorded.
          deps.store.setKv(`ref_buy_pending:${epochId}`, String(plan.residualUsd));
          residualUnits = await deps.batchBuyRexForReferrers(plan.residualUsd);
          const expectedUnits = BigInt(Math.max(0, Math.floor((plan.residualUsd / rexTwap) * Number(REX_BASE))));
          if (residualUnits * 10n < expectedUnits * 8n) {
            restorePayout(); // undoes A transfers AND the B payments above — all rows retry together
            deps.ledger.treasuryUnits += residualUnits;
            // The bought REX is referrer money now sitting in general treasury.
            // RESERVE it (atomically with the ledger snapshot) so the same-tick
            // platform sweep and the withdraw waterfall cannot take it before
            // next epoch's waterfall serves these rows from those very units.
            const parkedTotal = deps.store.parkedReferralAUnits() + residualUnits;
            deps.store.commitPayout(
              deps.ledger,
              [],
              now,
              `ref_paid_skip:${epochId}`,
              `residual buy under-filled (${residualUnits}/${expectedUnits} units) — rows retry next epoch`,
              [
                ['ref_parked_a_units', parkedTotal.toString()],
                [`ref_buy_pending:${epochId}`, ''], // buy accounted → clear intent
              ],
            );
            underfilled = true;
          }
        }
        residualUnitsOut = underfilled ? 0n : residualUnits;
        fromTreasuryOut = plan.fromTreasuryUnits;
        if (!underfilled) {
          const residualMark = residualUnits > 0n ? plan.residualUsd / (Number(residualUnits) / Number(REX_BASE)) : rexTwap;
          const residualPer = residualUnits > 0n ? distributeResidual(residualUnits, claims) : new Map<string, bigint>();
          // (3) credit each referrer's residual share, then mark their eligible rows
          //     paid — allocating the referrer's total units across rows by profit.
          for (const [referrerUserId, g] of byRef) {
            const treas = plan.treasuryPerReferrer.get(referrerUserId) ?? 0n;
            const resid = residualPer.get(referrerUserId) ?? 0n;
            if (resid > 0n) deps.ledger.creditRexUnits(referrerUserId, resid, residualMark);
            const alloc = proRataUnits(
              treas + resid,
              g.rows.map((r) => ({ id: String(r.id), w: BigInt(Math.max(0, Math.round(r.profit * 1e6))) })),
            );
            for (const r of g.rows) paidRows.push({ id: r.id, units: alloc.get(String(r.id)) ?? 0n });
          }
        }
      }

      // ---- atomic: ledger + every paid mark + receipt in ONE transaction.
      if (!underfilled) {
        // A successful A-waterfall pays EVERY eligible A row and distributes any
        // previously-parked residual → the parked-A reserve is fully consumed,
        // reset it to 0 in the same transaction. (Skip when there were no A
        // rows, so we never un-reserve a nonzero balance we didn't settle.)
        const clearParked: Array<[string, string]> =
          eligible.length > 0 ? [['ref_parked_a_units', '0']] : [];
        // Clear the residual-buy intent — the payout is now recorded on disk.
        clearParked.push([`ref_buy_pending:${epochId}`, '']);
        deps.store.commitPayout(
          deps.ledger,
          paidRows,
          now,
          `ref_paid:${epochId}`,
          JSON.stringify({
            rows: paidRows.length,
            treasuryUnits: fromTreasuryOut.toString(),
            residualUnits: residualUnitsOut.toString(),
            paidBUnits: paidBUnits.toString(),
          }),
          clearParked,
        );
      }
    } catch (e) {
      restorePayout(); // in-memory transfers undone; rows stay unpaid on disk
      deps.store.setKv(`ref_paid_skip:${epochId}`, String(e).slice(0, 200));
    }
  }
  return {
    epochId,
    ran: true,
    entries: res.entries.length,
    referrerUsdAggregate: res.referrerUsdAggregate,
    platformUnits: res.platformUnits,
  };
}

/** §7.5 sanity: the stream-A referrer share of a fee, exact in bigint. */
export function referrerShareUsd(feeUsd: number): number {
  return feeUsd * (Number(REFERRER_UNITS_NUM) / Number(FEE_UNITS_DEN));
}

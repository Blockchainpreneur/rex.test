// PRD-MAINNET §7.5 stream-A referral payout — PURE planning (unit-tested),
// wired by epochJob. The mechanism (verbatim spec): the referrer's 5% is paid
// in REX via a WATERFALL — (1) serve from TREASURY inventory at the 24h TWAP,
// (2) buy ONLY the aggregate residual of ALL the week's referrers in ONE TWAP
// (never a buy per referrer), (3) credit each referrer's INTERNAL ledger
// (their REX leaves with their normal withdrawal).
//
// All REX amounts are integer base units — a float in a 6-decimal token ledger
// produces un-auditable drift months later (§7.8).

export interface ReferrerClaim {
  referrerUserId: string;
  /** stream-A USD owed this epoch (already aggregated per referrer). */
  profitUsd: number;
}

/** Aggregate raw crystallize entries into one stream-A claim per referrer. */
export function aggregateStreamAClaims(
  entries: Array<{ referrerUserId: string | null; stream: 'A' | 'B'; profitUsd: number }>,
): ReferrerClaim[] {
  const byRef = new Map<string, number>();
  for (const e of entries) {
    if (e.stream !== 'A' || e.referrerUserId == null || !(e.profitUsd > 0)) continue;
    byRef.set(e.referrerUserId, (byRef.get(e.referrerUserId) ?? 0) + e.profitUsd);
  }
  return [...byRef].map(([referrerUserId, profitUsd]) => ({ referrerUserId, profitUsd }));
}

/** Micro-USD integer weight (keeps pro-rata exact in bigint). */
const wOf = (usd: number): bigint => BigInt(Math.max(0, Math.round(usd * 1e6)));

/** Exact bigint pro-rata: floor by weight, then hand out the remainder one
 *  unit at a time by descending weight (deterministic, loses nothing). */
export function proRataUnits(total: bigint, weights: Array<{ id: string; w: bigint }>): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const sumW = weights.reduce((s, x) => s + x.w, 0n);
  if (total <= 0n || sumW <= 0n) return out;
  let assigned = 0n;
  for (const { id, w } of weights) {
    const u = (total * w) / sumW;
    out.set(id, u);
    assigned += u;
  }
  let rem = total - assigned;
  const ordered = [...weights].sort((a, b) => (b.w > a.w ? 1 : b.w < a.w ? -1 : a.id < b.id ? -1 : 1));
  let i = 0;
  while (rem > 0n && ordered.length > 0) {
    const id = ordered[i % ordered.length]!.id;
    out.set(id, (out.get(id) ?? 0n) + 1n);
    rem -= 1n;
    i += 1;
  }
  return out;
}

export interface PayoutPlan {
  /** Total units to pull from treasury inventory (served @ rexTwap24). */
  fromTreasuryUnits: bigint;
  /** USD still owed after treasury — bought in the single batched TWAP. */
  residualUsd: number;
  /** Per-referrer split of the TREASURY units (pro-rata by profitUsd). */
  treasuryPerReferrer: Map<string, bigint>;
}

/** Plan the treasury-first split. `rexTwap24` is USD per whole REX; `rexBase`
 *  is 10^decimals. Treasury serves as much of the aggregate as it holds; the
 *  rest is the residual USD for the batched buy. */
export function planReferrerPayout(
  claims: ReferrerClaim[],
  treasuryUnits: bigint,
  rexTwap24: number,
  rexBase: bigint,
): PayoutPlan {
  const totalUsd = claims.reduce((s, c) => s + Math.max(0, c.profitUsd), 0);
  if (!(totalUsd > 0) || !(rexTwap24 > 0)) {
    return { fromTreasuryUnits: 0n, residualUsd: 0, treasuryPerReferrer: new Map() };
  }
  // Units the whole aggregate would need at the 24h TWAP.
  const neededUnits = BigInt(Math.floor((totalUsd / rexTwap24) * Number(rexBase)));
  const fromTreasuryUnits = neededUnits < treasuryUnits ? neededUnits : treasuryUnits;
  const treasuryUsdServed = (Number(fromTreasuryUnits) / Number(rexBase)) * rexTwap24;
  const residualUsd = Math.max(0, totalUsd - treasuryUsdServed);
  const weights = claims.map((c) => ({ id: c.referrerUserId, w: wOf(c.profitUsd) }));
  return {
    fromTreasuryUnits,
    residualUsd,
    treasuryPerReferrer: proRataUnits(fromTreasuryUnits, weights),
  };
}

/** Split the residual BOUGHT units across referrers pro-rata by profitUsd. */
export function distributeResidual(residualUnits: bigint, claims: ReferrerClaim[]): Map<string, bigint> {
  return proRataUnits(
    residualUnits,
    claims.map((c) => ({ id: c.referrerUserId, w: wOf(c.profitUsd) })),
  );
}

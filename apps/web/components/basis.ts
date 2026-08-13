// Operating basis per strategy archetype — keyed by the desc prefix (the
// part before "—" in the leader's desc). Educational prose only: no
// addresses, no positions, no fee figures (PRD hard rules). Shared by
// LeaderCard (Home) and StrategyCard (Strategies) so both tabs speak the
// same identity for the same leader.

export const BASIS: Record<string, { rows: [string, string][] }> = {
  Momentum: {
    rows: [
      ['Thesis', 'Strong directional moves persist longer than the market prices in.'],
      ['Entry', 'Joins confirmed directional expansion — never predicts the turn, follows it.'],
      ['Exit', 'Trailing stops ratchet behind price; winners run, losers are cut at structure.'],
      ['Risk', 'Position size scales with volatility; exposure drops fast in chop.'],
    ],
  },
  Scalper: {
    rows: [
      ['Thesis', 'Short-lived liquidity imbalances leave predictable micro-moves.'],
      ['Entry', 'High-frequency entries where order-flow shows one-sided pressure.'],
      ['Exit', 'Seconds-to-minutes holds; fixed small targets, immediate invalidation cuts.'],
      ['Risk', 'Many small independent bets — no single trade can matter.'],
    ],
  },
  'Mean reversion': {
    rows: [
      ['Thesis', 'In ranging regimes, extremes revert to value more often than they extend.'],
      ['Entry', 'Fades stretched moves at statistical extremes inside established ranges.'],
      ['Exit', 'Takes profit back at the mean; hard stop if the range breaks against it.'],
      ['Risk', 'Stands aside in trending regimes — regime filter gates every entry.'],
    ],
  },
  Breakout: {
    rows: [
      ['Thesis', 'Structural levels concentrate stops and orders; breaks travel far.'],
      ['Entry', 'Buys strength through key structural levels after compression.'],
      ['Exit', 'Asymmetric: small risk under the level, multiples of it on continuation.'],
      ['Risk', 'Sized so failed breaks cost a fraction of what real ones pay.'],
    ],
  },
  Rotation: {
    rows: [
      ['Thesis', 'Capital rotates; relative strength today predicts leadership tomorrow.'],
      ['Entry', 'Concentrates into what is outperforming the market basket.'],
      ['Exit', 'Rotates out as relative strength decays — momentum of the LEADERBOARD.'],
      ['Risk', 'Diversifies across the strongest names, never all-in on one.'],
    ],
  },
};

export function basisFor(desc: string): { rows: [string, string][] } | null {
  const key = desc.split('—')[0]?.trim() ?? '';
  return BASIS[key] ?? null;
}

// PRD §1.4: the ONLY fee copy allowed anywhere in UI is FEE_DISCLOSURE,
// verbatim, and no fee percentages appear in any UI source. (The referral
// tagline "Earn 5% of your invitees' profits" is §6.4-mandated copy about the
// referrer's share, not a fee rate — it is the single allowed exception.)

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FEE_DISCLOSURE, PAUSE_COPY } from '@rexfun/shared';

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir: string): { path: string; text: string }[] {
  return readdirSync(join(WEB_ROOT, dir))
    .filter((f) => /\.(tsx?|css)$/.test(f))
    .map((f) => ({ path: `${dir}/${f}`, text: readFileSync(join(WEB_ROOT, dir, f), 'utf8') }));
}

const ALL = [...sources('components'), ...sources('lib'), ...sources('app')];

describe('§1.4 fee disclosure', () => {
  it('is the exact PRD line', () => {
    expect(FEE_DISCLOSURE).toBe(
      'Variable performance fee on profits — you never pay on losses.',
    );
  });

  it('A5 pause copy is the exact PRD line', () => {
    expect(PAUSE_COPY).toBe('Pausing stops new entries; exits keep mirroring');
  });

  it('surfaces that must show the fee line import the constant (never a re-typed copy)', () => {
    for (const name of ['Landing.tsx', 'StrategySheet.tsx', 'Onboarding.tsx']) {
      const f = ALL.find((s) => s.path.endsWith(name));
      expect(f, `${name} missing`).toBeDefined();
      expect(f?.text).toContain('FEE_DISCLOSURE');
    }
  });

  it('no fee rate appears in any UI source', () => {
    // The §1.1 rates (2000/2500 bps ⇒ 20%/25%) must never reach the UI.
    // Risk-band percentages (§2.1 defs: DD ≤35%, pos ≤25%, …) are mandated
    // copy about drawdown/position sizing, NOT fees — so only fee-adjacent
    // percentages are forbidden.
    const forbidden = [
      /\b2[05]00\s*bps/i,
      /performance fee of/i,
      /fee[^.\n]{0,30}\b\d{1,2}\s?%/i, // "…fee … 20%"
      /\b\d{1,2}\s?%[^.\n]{0,30}fee/i, // "20% … fee"
    ];
    for (const s of ALL) {
      for (const re of forbidden) {
        expect(re.test(s.text), `${s.path} matches ${re}`).toBe(false);
      }
    }
  });

  it('the pause copy is rendered via the constant where the toggle-off lives', () => {
    const card = ALL.find((s) => s.path.endsWith('StrategyCard.tsx'));
    expect(card?.text).toContain('PAUSE_COPY');
  });
});

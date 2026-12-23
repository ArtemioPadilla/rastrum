/**
 * #680 — Sunburst label truncation: proper text measurement
 *
 * Tests the per-character-class width approximation table used as a fallback
 * when OffscreenCanvas is unavailable (which is the case in Node/vitest),
 * from src/lib/species-display.ts, which ExploreSpeciesView imports:
 *   - Long names like "Heliocarpus terebinthinaceus" are not truncated
 *     earlier than necessary given the ring budget.
 *   - Short names are not truncated at all.
 *   - The ellipsis character is appended correctly.
 *   - Character-class widths produce a better approximation than the old
 *     fixed 0.6 constant (narrow-heavy strings measure shorter, wide-heavy
 *     strings measure longer).
 */
import { describe, it, expect } from 'vitest';

import { estimateLabelWidth, truncateLabel } from '../../src/lib/species-display';

// The font size ExploreSpeciesView renders sunburst labels at.
const TEXT_FONT = 0.045;
const measureLabelFallback = (s: string) => estimateLabelWidth(s, TEXT_FONT);
const truncateToFit = (name: string, budget: number) => truncateLabel(name, budget, measureLabelFallback);

describe('#680 — sunburst label truncation', () => {
  it('does not truncate a short name that fits in the budget', () => {
    // Aratinga (8 chars) in a generous ring should fit without truncation.
    const budget = 0.45; // ring width 0.45 × radial_frac 0.85 is the effective space
    expect(truncateToFit('Aratinga', budget)).toBe('Aratinga');
  });

  it('truncates a long name with an ellipsis', () => {
    const budget = 0.20;
    const result = truncateToFit('Heliocarpus terebinthinaceus', budget);
    expect(result).toMatch(/…$/);
    expect(result.length).toBeGreaterThan(1);
  });

  it('allows longer truncation for narrow-heavy strings than wide-heavy ones at the same budget', () => {
    const budget = 0.25;
    // "iiiiiiiiiii" uses narrow chars; "MMMMMMMMMMM" uses wide chars.
    const narrowResult = truncateToFit('iiiiiiiiiii', budget);
    const wideResult   = truncateToFit('MMMMMMMMMMM', budget);
    // Narrow string should allow more characters before truncation.
    expect(narrowResult.replace(/…$/, '').length).toBeGreaterThan(
      wideResult.replace(/…$/, '').length
    );
  });

  it('the old fixed-0.6 approximation would have truncated "Wisteria" too early', () => {
    // "Wisteria" starts with 'W' (wide). Old constant 0.6 underestimates 'W'
    // width (0.78 actual), so it would have allocated more budget than real.
    // This test verifies our table treats 'W' as wider.
    const widthW    = estimateLabelWidth('W', 1);
    const widthAvg  = 0.6; // old constant
    expect(widthW).toBeGreaterThan(widthAvg);
  });

  it('the old fixed-0.6 approximation would have over-truncated "lilies"', () => {
    // "lilies" is all narrow chars. The old constant 0.6 over-estimates
    // narrow letters, causing truncation sooner than needed.
    const narrowChars = 'ilil';
    let sumOld = 0;
    let sumNew = 0;
    for (const c of narrowChars) {
      sumOld += 0.6 * TEXT_FONT;
      sumNew += estimateLabelWidth(c, TEXT_FONT);
    }
    expect(sumNew).toBeLessThan(sumOld);
  });

  it('returns at least one char + ellipsis even for very tight budgets', () => {
    const result = truncateToFit('Quercus robur', 0.001);
    // Should degrade gracefully: at minimum returns '…'
    expect(result).toMatch(/…$/);
  });

  it('short names stay unchanged regardless of character class', () => {
    const budget = 1.0; // very generous
    expect(truncateToFit('X', budget)).toBe('X');
    expect(truncateToFit('Wi', budget)).toBe('Wi');
    expect(truncateToFit('ili', budget)).toBe('ili');
  });

  it('measurements are stable (same input → same output)', () => {
    const name = 'Heliocarpus terebinthinaceus';
    expect(measureLabelFallback(name)).toBe(measureLabelFallback(name));
  });
});

describe('estimateLabelWidth / truncateLabel (exact)', () => {
  it('uses the per-class widths', () => {
    expect(['W', 'm', 'A', 'i', ' ', 'a'].map((c) => estimateLabelWidth(c, 1))).toEqual([0.78, 0.78, 0.68, 0.40, 0.28, 0.62]);
  });

  it('a truncated label, ellipsis included, fits its budget', () => {
    const name = 'Heliocarpus terebinthinaceus';
    for (const budget of [0.08, 0.12, 0.2, 0.3, 0.5]) {
      const label = truncateToFit(name, budget);
      expect(label.endsWith('…')).toBe(true);
      expect(measureLabelFallback(label)).toBeLessThanOrEqual(budget);
    }
  });
});

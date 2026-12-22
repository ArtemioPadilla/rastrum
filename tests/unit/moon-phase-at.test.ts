/**
 * lunarPhaseAt() (supabase/functions/_shared/moon.ts), which
 * enrich-environment stores as moon_phase / moon_illumination. Checked
 * against published new and full moons (UTC).
 */
import { describe, it, expect } from 'vitest';
import { lunarPhaseAt } from '../../supabase/functions/_shared/moon';

describe('lunarPhaseAt', () => {
  it.each([
    ['2024-04-08T18:21:00Z', 'new'],
    ['2024-04-23T23:49:00Z', 'full'],
    ['2026-01-03T10:03:00Z', 'full'],
    ['2026-02-01T22:09:00Z', 'full'],
    ['2026-01-18T19:52:00Z', 'new'],
  ])('%s is %s', (iso, phase) => {
    const r = lunarPhaseAt(new Date(iso));
    expect(r.phase).toBe(phase);
    expect(r.illumination).toBeCloseTo(phase === 'full' ? 1 : 0, 1);
  });

  it('a quarter is about half lit, waxing before full and waning after', () => {
    const first = lunarPhaseAt(new Date('2024-04-15T19:13:00Z'));
    const last = lunarPhaseAt(new Date('2024-05-01T11:27:00Z'));
    expect(first.phase).toBe('first_quarter');
    expect(last.phase).toBe('last_quarter');
    expect(first.illumination).toBeGreaterThan(0.35);
    expect(first.illumination).toBeLessThan(0.65);
  });
});

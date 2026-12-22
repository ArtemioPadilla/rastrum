/**
 * #748 — Observador del mes (Principle of Recognition): the pure parts of
 * src/components/home/HomeObservadorDelMes.astro.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  featuredMonthDate, featuredMonthRange, featuredProfileHref, featuredDisplayName,
  featuredObsCountLabel, topSpecies,
} from '../../src/lib/featured-observer';

const user = (username: string | null, display_name: string | null = null) =>
  ({ username, display_name, avatar_url: null });
const obs = (...names: (string | null)[]) =>
  names.map((n) => ({ identifications: n ? [{ taxa: { scientific_name: n } }] : [] }));

describe('Observador del mes (#748)', () => {
  it('links to the public profile page in the reader\'s language', () => {
    expect(featuredProfileHref('es', user('naturalista X'))).toBe('/es/u/?username=naturalista%20X');
    expect(featuredProfileHref('en', user('naturalistaX'))).toBe('/en/u/?username=naturalistaX');
  });

  it('picks the first day of the month (tests run in UTC)', () => {
    expect(featuredMonthDate(new Date('2026-05-15T12:00:00Z'))).toBe('2026-05-01');
    expect(featuredMonthDate(new Date('2026-12-31T23:00:00Z'))).toBe('2026-12-01');
  });

  it('counts observations from the first to the last second of the month', () => {
    expect(featuredMonthRange(new Date('2026-02-10T08:00:00Z'))).toEqual({
      start: '2026-02-01T00:00:00.000Z',
      end: '2026-02-28T23:59:59.000Z',
    });
  });

  it('prefers display_name, then username', () => {
    expect(featuredDisplayName(user('aves_mx', 'Aves Mx'))).toBe('Aves Mx');
    expect(featuredDisplayName(user('aves_mx'))).toBe('aves_mx');
    expect(featuredDisplayName(user(null))).toBe('?');
  });

  it('pluralises the observation count in both languages', () => {
    expect(featuredObsCountLabel(1, 'es')).toBe('1 observación este mes');
    expect(featuredObsCountLabel(3, 'es')).toBe('3 observaciones este mes');
    expect(featuredObsCountLabel(1, 'en')).toBe('1 observation this month');
    expect(featuredObsCountLabel(0, 'en')).toBe('0 observations this month');
  });

  it('shows the three most observed species, skipping unidentified ones', () => {
    const rows = obs('A', 'B', 'B', 'C', 'C', 'C', 'D', null);
    expect(topSpecies(rows)).toEqual(['C', 'B', 'A']);
    expect(topSpecies([])).toEqual([]);
  });

  it('schema contains featured_observers table', () => {
    const schema = readFileSync(join(process.cwd(), 'docs/specs/infra/supabase-schema.sql'), 'utf-8');
    expect(schema).toContain('CREATE TABLE IF NOT EXISTS public.featured_observers');
    expect(schema).toContain('month_date');
  });
});

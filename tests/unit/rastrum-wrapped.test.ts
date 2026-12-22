/**
 * #725 — Rastrum Wrapped (Principle of Self-Monitoring)
 *
 * The year's numbers come from aggregateWrapped() in the Edge Function's own
 * stats module, which the handler calls.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  aggregateWrapped,
  isWrappedCacheFresh,
  WRAPPED_CACHE_TTL_MS,
  WRAPPED_PAYLOAD_VERSION,
  DEFAULT_WRAPPED_TZ,
  localHour,
  wrappedTimeZone,
  wrappedYearBounds,
  type WrappedMedia,
  type WrappedObservation,
} from '../../supabase/functions/generate-wrapped/stats';

const taxon = (es: string, nom059: string | null = null) => ({
  common_name_es: es, common_name_en: null, nom059_status: nom059,
});
const photo = (url: string, extra: Partial<WrappedMedia> = {}): WrappedMedia => ({
  url, thumbnail_url: null, is_primary: false, media_type: 'photo', deleted_at: null, ...extra,
});
let n = 0;
function obs(p: Omit<Partial<WrappedObservation>, 'reactions'> & { sci?: string; nom059?: string | null; reactions?: number }): WrappedObservation {
  n++;
  return {
    id: p.id ?? `o${n}`,
    observed_at: p.observed_at ?? '2026-05-01T12:00:00Z',
    habitat: p.habitat ?? null,
    media: p.media ?? [],
    identifications: p.sci ? [{ scientific_name: p.sci, is_primary: true, taxa: taxon(p.sci, p.nom059 ?? null) }] : [],
    reactions: typeof p.reactions === 'number' ? [{ count: p.reactions }] : [],
  };
}

describe('Rastrum Wrapped (#725)', () => {
  it('counts each primary identification once per observation', () => {
    const s = aggregateWrapped([obs({ sci: 'Quercus robur' }), obs({ sci: 'Quercus robur' }), obs({ sci: 'Pinus sylvestris' })], 'UTC');
    expect(s.total_species).toBe(2);
    expect(s.top_species.map((t) => [t.scientific_name, t.count])).toEqual([['Quercus robur', 2], ['Pinus sylvestris', 1]]);
    expect(s.top_species[0].common_name_es).toBe('Quercus robur');
  });

  it('a non-primary identification does not count as a species', () => {
    const o = obs({});
    o.identifications = [{ scientific_name: 'Zea mays', is_primary: false, taxa: null }];
    expect(aggregateWrapped([o], 'UTC').total_species).toBe(0);
  });

  it('keeps the five most-seen species, most first', () => {
    const list = ['A', 'B', 'B', 'C', 'C', 'C', 'D', 'E', 'F', 'F'].map((sci) => obs({ sci }));
    const s = aggregateWrapped(list, 'UTC');
    expect(s.top_species).toHaveLength(5);
    expect(s.top_species[0].scientific_name).toBe('C');
    expect(s.top_species[1].count).toBe(2);
    expect(s.total_species).toBe(6);
  });

  it('counts habitats and skips observations without one', () => {
    const s = aggregateWrapped([obs({ habitat: 'bosque' }), obs({ habitat: 'bosque' }), obs({ habitat: 'selva' }), obs({})], 'UTC');
    expect(s.habitats).toEqual([{ habitat: 'bosque', count: 2 }, { habitat: 'selva', count: 1 }]);
  });

  it('peak hour is the hour with most observations in the given timezone, and null for an empty year', () => {
    const s = aggregateWrapped([
      obs({ observed_at: '2026-05-01T06:00:00Z' }),
      obs({ observed_at: '2026-05-01T06:30:00Z' }),
      obs({ observed_at: '2026-05-01T08:00:00Z' }),
    ], 'UTC');
    expect(s.peak_hour).toBe(6);
    expect(aggregateWrapped([], 'UTC').peak_hour).toBeNull();
  });

  it('in Mexico City the same observations peak 6 hours earlier than in UTC', () => {
    const list = [obs({ observed_at: '2026-05-01T13:00:00Z' }), obs({ observed_at: '2026-05-01T13:40:00Z' }), obs({ observed_at: '2026-05-01T20:00:00Z' })];
    expect(aggregateWrapped(list, 'UTC').peak_hour).toBe(13);
    expect(aggregateWrapped(list, 'America/Mexico_City').peak_hour).toBe(7);
  });

  it('first and last dates follow the read order', () => {
    const s = aggregateWrapped([obs({ observed_at: '2026-01-02T00:00:00Z' }), obs({ observed_at: '2026-11-30T00:00:00Z' })], 'UTC');
    expect(s.first_obs_date).toBe('2026-01-02T00:00:00Z');
    expect(s.last_obs_date).toBe('2026-11-30T00:00:00Z');
    expect(aggregateWrapped([], 'UTC').first_obs_date).toBeNull();
  });

  it('top photo is the most-reacted observation that still has a photo, primary photo first', () => {
    const s = aggregateWrapped([
      obs({ id: 'a', reactions: 2, media: [photo('a.jpg', { is_primary: true })] }),
      obs({ id: 'b', reactions: 5, media: [photo('b1.jpg'), photo('b2.jpg', { is_primary: true })] }),
      obs({ id: 'c', reactions: 5, media: [photo('c.jpg', { is_primary: true })] }),
      obs({ id: 'd', reactions: 9, media: [photo('d.jpg', { deleted_at: '2026-05-02T00:00:00Z' }), photo('d.mp3', { media_type: 'audio' })] }),
      obs({ id: 'e', reactions: 20 }),
    ], 'UTC');
    expect(s.top_photo_obs_id).toBe('b');
    expect(s.top_photo_url).toBe('b2.jpg');
    expect(aggregateWrapped([obs({ reactions: 0, media: [photo('x.jpg')] })], 'UTC').top_photo_obs_id).toBeNull();
  });

  it('a species\' picture is the person\'s own earliest live photo of it, thumbnail first', () => {
    const s = aggregateWrapped([
      obs({ sci: 'Ara macao' }),
      obs({ sci: 'Ara macao', media: [photo('gone.jpg', { deleted_at: '2026-05-02T00:00:00Z' })] }),
      obs({ sci: 'Ara macao', media: [photo('full.jpg', { thumbnail_url: 'thumb.jpg' })] }),
      obs({ sci: 'Ara macao', media: [photo('later.jpg')] }),
      obs({ sci: 'Zea mays', media: [photo('zea.jpg')] }),
      obs({ sci: 'Pinus', media: [photo('song.mp3', { media_type: 'audio' })] }),
    ], 'UTC');
    const pic = Object.fromEntries(s.top_species.map((t) => [t.scientific_name, t.thumbnail_url]));
    expect(pic).toEqual({ 'Ara macao': 'thumb.jpg', 'Zea mays': 'zea.jpg', Pinus: null });
  });

  it('counts threatened species once each', () => {
    const s = aggregateWrapped([obs({ sci: 'Ara macao', nom059: 'P' }), obs({ sci: 'Ara macao', nom059: 'P' }), obs({ sci: 'Zea mays' })], 'UTC');
    expect(s.threatened_species_count).toBe(1);
  });

  it('the person\'s timezone, else Mexico City', () => {
    expect(DEFAULT_WRAPPED_TZ).toBe('America/Mexico_City');
    expect(wrappedTimeZone('Europe/Madrid')).toBe('Europe/Madrid');
    expect(wrappedTimeZone(null)).toBe('America/Mexico_City');
    expect(wrappedTimeZone('')).toBe('America/Mexico_City');
    expect(wrappedTimeZone('Not/A_Zone')).toBe('America/Mexico_City');
  });

  it('the year runs from local midnight on 1 January to the next', () => {
    expect(wrappedYearBounds(2025, 'America/Mexico_City')).toEqual({ start: '2025-01-01T06:00:00.000Z', end: '2026-01-01T06:00:00.000Z' });
    expect(wrappedYearBounds(2025, 'Europe/Madrid')).toEqual({ start: '2024-12-31T23:00:00.000Z', end: '2025-12-31T23:00:00.000Z' });
    expect(wrappedYearBounds(2025, 'Asia/Kolkata')).toEqual({ start: '2024-12-31T18:30:00.000Z', end: '2025-12-31T18:30:00.000Z' });
    expect(wrappedYearBounds(2025, 'UTC')).toEqual({ start: '2025-01-01T00:00:00.000Z', end: '2026-01-01T00:00:00.000Z' });
  });

  it('local hour follows daylight saving', () => {
    expect(localHour('America/New_York', '2025-01-15T17:00:00Z')).toBe(12);
    expect(localHour('America/New_York', '2025-07-15T17:00:00Z')).toBe(13);
  });

  it('a cached payload is served only while fresh and of the current version', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const at = (ms: number) => new Date(now - ms).toISOString();
    const current = { version: WRAPPED_PAYLOAD_VERSION };
    expect(isWrappedCacheFresh({ generated_at: at(WRAPPED_CACHE_TTL_MS - 1000), payload: current }, now)).toBe(true);
    expect(isWrappedCacheFresh({ generated_at: at(WRAPPED_CACHE_TTL_MS + 1000), payload: current }, now)).toBe(false);
    expect(isWrappedCacheFresh({ generated_at: at(1000), payload: {} }, now)).toBe(false);
    expect(isWrappedCacheFresh({ generated_at: at(1000), payload: { version: WRAPPED_PAYLOAD_VERSION - 1 } }, now)).toBe(false);
    expect(isWrappedCacheFresh({ generated_at: at(1000), payload: null }, now)).toBe(false);
    expect(WRAPPED_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    // Payloads cached by version 2 counted the year and hours in UTC.
    expect(WRAPPED_PAYLOAD_VERSION).toBe(3);
  });

  it('the handler builds its payload from aggregateWrapped and the cache check', () => {
    const src = readFileSync('supabase/functions/generate-wrapped/index.ts', 'utf-8');
    expect(src).toContain('const stats = aggregateWrapped((obsData ?? []) as unknown as WrappedObservation[], tz);');
    expect(src).toContain('const { start: yearStart, end: yearEnd } = wrappedYearBounds(year, tz);');
    expect(src).toContain('...stats,');
    expect(src).toContain('if (cached && isWrappedCacheFresh(cached)) {');
    expect(src).toContain('version: WRAPPED_PAYLOAD_VERSION,');
  });

  it('EF file exists and references wrapped_cache', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(process.cwd(), 'supabase/functions/generate-wrapped/index.ts'),
      'utf-8',
    );
    expect(src).toContain('wrapped_cache');
    expect(src).toContain('top_species');
    expect(src).toContain('longest_streak_days');
  });

  it('schema contains wrapped_cache table', () => {
    const fs = require('fs');
    const path = require('path');
    const schema = fs.readFileSync(
      path.join(process.cwd(), 'docs/specs/infra/supabase-schema.sql'),
      'utf-8',
    );
    expect(schema).toContain('CREATE TABLE IF NOT EXISTS public.wrapped_cache');
  });

  it('EN wrapped page exists', () => {
    const fs = require('fs');
    const path = require('path');
    expect(fs.existsSync(
      path.join(process.cwd(), 'src/pages/en/profile/wrapped/index.astro'),
    )).toBe(true);
  });

  it('ES wrapped page exists', () => {
    const fs = require('fs');
    const path = require('path');
    expect(fs.existsSync(
      path.join(process.cwd(), 'src/pages/es/perfil/wrapped/index.astro'),
    )).toBe(true);
  });
});

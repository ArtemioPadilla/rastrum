/**
 * Explore → Map filter bar (#670): src/lib/explore-filters.ts, which
 * ExploreMapView.astro (URL state) and ExploreMap.astro (per-point
 * predicate) import.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  matchesExploreFilters as matchesFilters, filtersFromParams, writeFiltersToUrl, localDay,
  countActiveFilters as countActive, type ExploreFilters, type MapPointProps as FeatureProperties,
} from '../../src/lib/explore-filters';

// Fixtures: observed_on is the reader's local day ExploreMap.astro stores on each point.
const OBS_QUERCUS: FeatureProperties = {
  species:         'Quercus robur',
  observed_on:     '2026-03-15',
  observer_handle: 'artemio',
  observed_month:  2,  // 0-indexed (UTC month)
};

const OBS_JAGUAR: FeatureProperties = {
  species:         'Panthera onca',
  observed_on:     '2026-07-04',
  observer_handle: 'pame',
  observed_month:  6,
};

const OBS_PENDING: FeatureProperties = {
  species:         'Unknown',
  observed_on:     null,
  observed_month:  null,
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ExploreMapView — matchesFilters: no filters', () => {
  const empty: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: '' };

  it('passes all observations when no filters are set', () => {
    expect(matchesFilters(OBS_QUERCUS, empty)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  empty)).toBe(true);
  });
});

describe('ExploreMapView — matchesFilters: taxon', () => {
  it('matches taxon case-insensitively', () => {
    const f: ExploreFilters = { taxon: 'quercus', dateFrom: '', dateTo: '', observer: '' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(false);
  });

  it('matches partial scientific name', () => {
    const f: ExploreFilters = { taxon: 'Panthera', dateFrom: '', dateTo: '', observer: '' };
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(true);
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(false);
  });
});

describe('ExploreMapView — matchesFilters: date range', () => {
  it('passes observation within date range', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '2026-01-01', dateTo: '2026-06-30', observer: '' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(false);
  });

  it('passes observation on exact boundary dates', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '2026-03-15', dateTo: '2026-03-15', observer: '' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(true);
  });

  it('rejects observation with empty date when date filter is active', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '2026-01-01', dateTo: '', observer: '' };
    expect(matchesFilters(OBS_PENDING, f)).toBe(false);
  });

  it('includes the whole end day', () => {
    const late: FeatureProperties = { species: 'x', observed_on: '2026-03-15' };
    expect(matchesFilters(late, { taxon: '', dateFrom: '', dateTo: '2026-03-15', observer: '' })).toBe(true);
    expect(matchesFilters(late, { taxon: '', dateFrom: '', dateTo: '2026-03-14', observer: '' })).toBe(false);
  });

  it('only dateFrom set — rejects older observations', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '2026-05-01', dateTo: '', observer: '' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(false);  // March < May
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(true);   // July >= May
  });
});

describe('ExploreMapView — matchesFilters: observer', () => {
  it('matches observer handle case-insensitively', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: 'ARTEMIO' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(false);
  });

  it('strips leading @ before matching', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: '@pame' };
    expect(matchesFilters(OBS_JAGUAR,  f)).toBe(true);
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(false);
  });

  it('matches partial handle', () => {
    const f: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: 'arte' };
    expect(matchesFilters(OBS_QUERCUS, f)).toBe(true);
  });
});

describe('ExploreMapView — matchesFilters: month (TimeSlider)', () => {
  const empty: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: '' };

  it('respects activeMonth filter', () => {
    expect(matchesFilters(OBS_QUERCUS, empty, 2)).toBe(true);  // March = month index 2
    expect(matchesFilters(OBS_QUERCUS, empty, 5)).toBe(false);
  });

  it('null activeMonth passes all months', () => {
    expect(matchesFilters(OBS_QUERCUS, empty, null)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  empty, null)).toBe(true);
  });

  it('observation with null observed_month fails when activeMonth set', () => {
    expect(matchesFilters(OBS_PENDING, empty, 2)).toBe(false);
  });
});

describe('ExploreMapView — matchesFilters: combined', () => {
  it('all filters applied together — correct intersection', () => {
    const f: ExploreFilters = {
      taxon:    'quercus',
      dateFrom: '2026-01-01',
      dateTo:   '2026-12-31',
      observer: 'artemio',
    };
    expect(matchesFilters(OBS_QUERCUS, f, null)).toBe(true);
    expect(matchesFilters(OBS_JAGUAR,  f, null)).toBe(false);
  });
});

// ── URL param round-trip ───────────────────────────────────────────────────

describe('ExploreMapView — URL param round-trip', () => {
  it('writes filters into the URL and reads them back', () => {
    const original: ExploreFilters = { taxon: 'Quercus', dateFrom: '2026-01-01', dateTo: '2026-12-31', observer: 'artemio' };
    const url = new URL('https://rastrum.org/en/explore/map/?view=x');
    writeFiltersToUrl(url, original);
    expect(filtersFromParams(url.searchParams)).toEqual(original);
    expect(url.searchParams.get('view')).toBe('x');
  });

  it('removes cleared filters from the URL', () => {
    const url = new URL('https://rastrum.org/en/explore/map/?taxon=q&observer=a');
    writeFiltersToUrl(url, { taxon: '', dateFrom: '', dateTo: '', observer: '' });
    expect(url.search).toBe('');
  });

  it('countActive returns correct count', () => {
    expect(countActive({ taxon: 'q', dateFrom: '', dateTo: '', observer: '' })).toBe(1);
    expect(countActive({ taxon: 'q', dateFrom: '2026-01-01', dateTo: '', observer: 'a' })).toBe(3);
    expect(countActive({ taxon: '', dateFrom: '', dateTo: '', observer: '' })).toBe(0);
  });
});

describe('ExploreMap.astro wiring', () => {
  const src = readFileSync('src/components/ExploreMap.astro', 'utf8');

  it('filters on the ISO day, not the localized display date', () => {
    // "15 ene 2026" (es-MX) does not parse, so a date range could not apply in Spanish.
    expect(Number.isNaN(Date.parse('15 ene 2026'))).toBe(true);
    expect(src).toContain('observed_on: observedAt ? localDay(new Date(observedAt)) : null');
    expect(src).toContain('matchesExploreFilters(f.properties as MapPointProps, activeFilters, activeMonth)');
  });
});

describe('localDay', () => {
  it('is the day in the reader\'s time zone, as the popup shows it', () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = 'America/Mexico_City';
      expect(localDay(new Date('2026-12-20T03:00:00Z'))).toBe('2026-12-19');
      process.env.TZ = 'UTC';
      expect(localDay(new Date('2026-12-20T03:00:00Z'))).toBe('2026-12-20');
    } finally {
      process.env.TZ = tz;
    }
  });
});

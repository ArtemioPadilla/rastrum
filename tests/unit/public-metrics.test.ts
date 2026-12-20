/**
 * Public /metrics/ rules (autonomy plan 2.8): "no data" is null and never 0,
 * and AI accuracy is published only for n >= MIN_N_THRESHOLD (honest norms).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  cleanCount, cleanIsoDate, cleanRate, countDistinctCountries, EMPTY_METRICS, fetchPublicMetrics, formatCount, formatPercent,
  knownSource, MIN_PUBLISH_N, publishableAccuracy, researchGradeShare,
} from '../../scripts/lib/public-metrics';
import { MIN_N_THRESHOLD } from '../../src/lib/peer-norms';

describe('researchGradeShare', () => {
  it('is null when a side is unknown or the base is zero', () => {
    expect(researchGradeShare({ research_grade: null, observations: 10 })).toBeNull();
    expect(researchGradeShare({ research_grade: 1, observations: null })).toBeNull();
    expect(researchGradeShare({ research_grade: 0, observations: 0 })).toBeNull();
  });
  it('is a fraction otherwise', () => {
    expect(researchGradeShare({ research_grade: 25, observations: 100 })).toBe(0.25);
    expect(researchGradeShare({ research_grade: 0, observations: 100 })).toBe(0);
  });
});

describe('publishableAccuracy', () => {
  const rows = [
    { source: 'plantnet', n: 49, n_exact: 40, exact_rate: 0.8163 },
    { source: 'claude_haiku', n: 120, n_exact: 90, exact_rate: 0.75 },
    { source: 'birdnet', n: 50, n_exact: 45, exact_rate: 0.9 },
    { source: 'broken', n: 80, n_exact: 1, exact_rate: null },
  ];
  it('drops n < MIN_N_THRESHOLD and rows without a rate, best first', () => {
    expect(MIN_PUBLISH_N).toBe(MIN_N_THRESHOLD);
    expect(publishableAccuracy(rows).map((r) => r.source)).toEqual(['birdnet', 'claude_haiku']);
  });
});

describe('countDistinctCountries', () => {
  it('counts distinct ISO alpha-2 codes, case-insensitive, ignoring junk', () => {
    expect(countDistinctCountries([
      { country_code: 'MX' }, { country_code: 'mx' }, { country_code: 'CO' }, { country_code: null }, { country_code: '' }, { country_code: 'XXX' },
    ])).toBe(2);
  });
});

describe('formatting never turns missing data into 0', () => {
  it('returns null for null', () => {
    expect(formatCount(null, 'en')).toBeNull();
    expect(formatPercent(null, 'es')).toBeNull();
  });
  it('formats real values, including a real zero', () => {
    expect(formatCount(12345, 'en')).toBe('12,345');
    expect(formatCount(0, 'en')).toBe('0');
    expect(formatPercent(0.256, 'en')).toBe('25.6%');
  });
});

describe('SQL threshold', () => {
  it('the SQL snapshot publishes with the same threshold as MIN_N_THRESHOLD', () => {
    const sql = readFileSync(resolve(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    expect(sql).toContain(`HAVING sum(w.n) >= ${MIN_N_THRESHOLD};`);
    expect(sql).toContain(`n           integer     NOT NULL CHECK (n >= ${MIN_N_THRESHOLD}),`);
  });
});

describe('sanitizers', () => {
  it('knownSource returns the allowlisted constant or null', () => {
    expect(knownSource('plantnet')).toBe('plantnet');
    expect(knownSource('human')).toBeNull();
    expect(knownSource('<script>')).toBeNull();
    expect(knownSource(42)).toBeNull();
  });
  it('cleanCount / cleanRate / cleanIsoDate reject anything off-shape', () => {
    expect(cleanCount(12)).toBe(12);
    expect(cleanCount('34')).toBe(34);
    expect(cleanCount(-1)).toBeNull();
    expect(cleanCount(1.5)).toBeNull();
    expect(cleanCount('1e9')).toBeNull();
    expect(cleanRate('0.75')).toBe(0.75);
    expect(cleanRate(1.2)).toBeNull();
    expect(cleanIsoDate('2026-12-14')).toBe('2026-12-14');
    expect(cleanIsoDate('2026-02-30')).toBeNull();
    expect(cleanIsoDate('2026-12-14T00:00:00Z')).toBeNull();
  });
});

describe('fetchPublicMetrics', () => {
  type Route = { status?: number; body?: unknown; range?: string };
  function fakeFetch(routes: Array<[RegExp, Route]>): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const u = String(input);
      const hit = routes.find(([re]) => re.test(u))?.[1];
      if (!hit) return new Response('{}', { status: 500 });
      const headers = new Headers(hit.range ? { 'content-range': hit.range } : {});
      return new Response(hit.body === undefined ? null : JSON.stringify(hit.body), { status: hit.status ?? 200, headers });
    }) as typeof fetch;
  }

  it('reads counts, allowlists sources and keeps the latest week only', async () => {
    const m = await fetchPublicMetrics('https://x.supabase.co/', 'k', fakeFetch([
      [/mv_platform_stats/, { body: [{ total_species: 34, total_observers: 5 }] }],
      [/rest\/v1\/observations\?/, { status: 206, range: '0-0/62' }],
      [/rest\/v1\/identifications\?/, { status: 206, range: '*/0' }],
      [/places\?/, { body: [{ country_code: 'MX' }, { country_code: 'MX' }] }],
      [/ai_accuracy_public/, { body: [
        { iso_week: '2026-12-14', source: 'plantnet', n: 60, n_exact: 45, exact_rate: '0.7500' },
        { iso_week: '2026-12-14', source: 'evil<b>', n: 90, n_exact: 90, exact_rate: 1 },
        { iso_week: '2026-12-07', source: 'gemini', n: 70, n_exact: 70, exact_rate: 1 },
      ] }],
    ]));
    expect(m).toMatchObject({ observations: 62, species: 34, observers: 5, research_grade: 0, countries: 1, ai_accuracy_week: '2026-12-14' });
    expect(m.ai_accuracy).toEqual([{ source: 'plantnet', n: 60, n_exact: 45, exact_rate: 0.75 }]);
    expect(m.generated_at).not.toBeNull();
  });

  it('turns every failure into null ("no data"), never 0, and writes no date', async () => {
    const m = await fetchPublicMetrics('https://x.supabase.co', 'k', fakeFetch([]));
    expect(m).toEqual({ ...EMPTY_METRICS, generated_at: null });
  });
});

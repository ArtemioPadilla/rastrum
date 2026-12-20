/**
 * Public /metrics/ rules (autonomy plan 2.8): "no data" is null and never 0,
 * and AI accuracy is published only for n >= MIN_N_THRESHOLD (honest norms).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  countDistinctCountries, EMPTY_METRICS, formatCount, formatPercent, MIN_PUBLISH_N, publishableAccuracy, researchGradeShare,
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

describe('committed placeholder and SQL threshold', () => {
  it('public/data/public-metrics.json placeholder has no numbers', () => {
    const json = JSON.parse(readFileSync(resolve(__dirname, '../../public/data/public-metrics.json'), 'utf8'));
    expect(Object.keys(json).sort()).toEqual(Object.keys(EMPTY_METRICS).sort());
  });
  it('the SQL snapshot publishes with the same threshold as MIN_N_THRESHOLD', () => {
    const sql = readFileSync(resolve(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    expect(sql).toContain(`HAVING sum(w.n) >= ${MIN_N_THRESHOLD};`);
    expect(sql).toContain(`n           integer     NOT NULL CHECK (n >= ${MIN_N_THRESHOLD}),`);
  });
});

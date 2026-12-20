#!/usr/bin/env tsx
/**
 * Build-time fetcher for the public /metrics/ page (autonomy plan 2.8).
 * Writes public/data/public-metrics.json, read by MetricsView at build.
 *
 * Uses only the publishable anon key, so every number is what an anonymous
 * visitor could read through RLS. Aggregates only: nothing per user, no
 * locations. A value that cannot be read is written as null (the page says
 * "no data"), never 0, and a failed run never reuses stale numbers under a
 * new date.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  countDistinctCountries,
  EMPTY_METRICS,
  publishableAccuracy,
  type AiAccuracyRow,
  type PublicMetrics,
} from './lib/public-metrics.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'data');
const OUT_FILE = join(OUT_DIR, 'public-metrics.json');
const COUNTRY_PAGE = 1000;
const COUNTRY_MAX_PAGES = 50;

function write(m: PublicMetrics): void {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(m, null, 2) + '\n');
}

async function main(): Promise<void> {
  const url = (process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) {
    console.warn('[public-metrics] SUPABASE env not set — writing "no data"');
    write(EMPTY_METRICS);
    return;
  }
  const headers = { apikey: key, Authorization: `Bearer ${key}` };

  async function count(resource: string): Promise<number | null> {
    try {
      const res = await fetch(`${url}/rest/v1/${resource}`, {
        method: 'HEAD',
        headers: { ...headers, Prefer: 'count=exact', Range: '0-0' },
      });
      if (!res.ok && res.status !== 206) return null;
      const m = res.headers.get('content-range')?.match(/\/(\d+)$/);
      return m ? Number.parseInt(m[1], 10) : null;
    } catch {
      return null;
    }
  }

  async function json<T>(resource: string, extra: Record<string, string> = {}): Promise<T | null> {
    try {
      const res = await fetch(`${url}/rest/v1/${resource}`, { headers: { ...headers, ...extra } });
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  }

  async function countries(): Promise<number | null> {
    const rows: Array<{ country_code: string | null }> = [];
    for (let page = 0; page < COUNTRY_MAX_PAGES; page++) {
      const from = page * COUNTRY_PAGE;
      // observations has no country column; places do, with a denormalized
      // obs_count, and they are publicly readable.
      const batch = await json<Array<{ country_code: string | null }>>(
        'places?select=country_code&obs_count=gt.0&country_code=not.is.null&order=id',
        { Range: `${from}-${from + COUNTRY_PAGE - 1}` },
      );
      if (batch === null) return null;
      rows.push(...batch);
      if (batch.length < COUNTRY_PAGE) return countDistinctCountries(rows);
    }
    return null; // too many rows to scan honestly; say "no data" rather than undercount
  }

  const [stats, observations, researchGrade, nCountries, accuracy] = await Promise.all([
    json<Array<{ total_species: number | null; total_observers: number | null }>>(
      'mv_platform_stats?select=total_species,total_observers',
    ),
    count('observations?select=id&sync_status=eq.synced'),
    count('identifications?select=id,observations!inner(sync_status)&is_primary=eq.true&is_research_grade=eq.true&observations.sync_status=eq.synced'),
    countries(),
    json<Array<AiAccuracyRow & { iso_week: string }>>(
      'ai_accuracy_public?select=iso_week,source,n,n_exact,exact_rate&order=iso_week.desc&limit=50',
    ),
  ]);

  const latestWeek = accuracy?.[0]?.iso_week ?? null;
  const rows = (accuracy ?? [])
    .filter((r) => r.iso_week === latestWeek)
    .map((r) => ({ source: r.source, n: r.n, n_exact: r.n_exact, exact_rate: r.exact_rate === null ? null : Number(r.exact_rate) }));

  const s = stats?.[0];
  const m: PublicMetrics = {
    generated_at: new Date().toISOString(),
    observations,
    species: typeof s?.total_species === 'number' ? s.total_species : null,
    observers: typeof s?.total_observers === 'number' ? s.total_observers : null,
    research_grade: researchGrade,
    countries: nCountries,
    ai_accuracy_week: latestWeek,
    ai_accuracy: publishableAccuracy(rows),
  };
  const anyValue = [m.observations, m.species, m.observers, m.research_grade, m.countries].some((v) => v !== null)
    || m.ai_accuracy.length > 0;
  if (!anyValue) m.generated_at = null;
  write(m);
  console.log(`[public-metrics] obs=${m.observations ?? 'n/a'} species=${m.species ?? 'n/a'} observers=${m.observers ?? 'n/a'} rg=${m.research_grade ?? 'n/a'} countries=${m.countries ?? 'n/a'} ai_sources=${m.ai_accuracy.length}`);
}

main().catch((err) => {
  console.error('[public-metrics] error', (err as Error)?.message ?? err);
  write(EMPTY_METRICS);
});

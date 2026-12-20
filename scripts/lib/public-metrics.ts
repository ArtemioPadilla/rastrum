// Public /metrics/ data (autonomy plan 2.8, W5). Pure helpers shared by the
// build-time fetcher (scripts/fetch-public-metrics.ts) and the page.
// Rules: aggregates only (nothing per user, no locations); a value that
// could not be read is null and renders "no data", never 0; AI accuracy is
// shown only for sources with n >= MIN_N_THRESHOLD.

/**
 * Same value as MIN_N_THRESHOLD in src/lib/peer-norms.ts (that module pulls
 * in the browser Supabase client, so it cannot be imported from a Node build
 * script). tests/unit/public-metrics.test.ts pins the two together.
 */
export const MIN_PUBLISH_N = 50;

export interface AiAccuracyRow {
  source: string;
  n: number;
  n_exact: number;
  exact_rate: number | null;
}

export interface PublicMetrics {
  /** ISO time the data was fetched, or null when no fetch succeeded. */
  generated_at: string | null;
  observations: number | null;
  species: number | null;
  observers: number | null;
  research_grade: number | null;
  countries: number | null;
  /** ISO week of the AI accuracy snapshot, or null. */
  ai_accuracy_week: string | null;
  ai_accuracy: AiAccuracyRow[];
}

export const EMPTY_METRICS: PublicMetrics = {
  generated_at: null,
  observations: null,
  species: null,
  observers: null,
  research_grade: null,
  countries: null,
  ai_accuracy_week: null,
  ai_accuracy: [],
};

/** Share of research-grade observations, or null when either side is unknown or the base is 0. */
export function researchGradeShare(m: Pick<PublicMetrics, 'research_grade' | 'observations'>): number | null {
  if (m.research_grade === null || m.observations === null || m.observations <= 0) return null;
  return Math.min(1, Math.max(0, m.research_grade / m.observations));
}

/** Rows safe to publish: n >= MIN_N_THRESHOLD and a valid rate, best first. */
export function publishableAccuracy(rows: AiAccuracyRow[], min: number = MIN_PUBLISH_N): AiAccuracyRow[] {
  return rows
    .filter((r) => Number.isInteger(r.n) && r.n >= min && Number.isFinite(r.exact_rate ?? NaN))
    .sort((a, b) => (b.exact_rate ?? 0) - (a.exact_rate ?? 0) || a.source.localeCompare(b.source));
}

/** Distinct non-empty country codes. */
export function countDistinctCountries(rows: Array<{ country_code?: string | null }>): number {
  const set = new Set<string>();
  for (const r of rows) {
    const c = (r.country_code ?? '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(c)) set.add(c);
  }
  return set.size;
}

/** Locale-formatted count, or null (the caller renders "no data"). */
export function formatCount(value: number | null, lang: 'en' | 'es'): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  return new Intl.NumberFormat(lang === 'es' ? 'es-MX' : 'en-US').format(value);
}

export function formatPercent(value: number | null, lang: 'en' | 'es'): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  return new Intl.NumberFormat(lang === 'es' ? 'es-MX' : 'en-US', { style: 'percent', maximumFractionDigits: 1 }).format(value);
}

// Public /metrics/ data (autonomy plan 2.8, W5). Fetched once per build from
// MetricsView's frontmatter (no intermediate file) with the anon key only.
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

/** Machine identifier sources (identifications_source_check minus 'human'). */
export const KNOWN_SOURCES = [
  'plantnet', 'claude_haiku', 'claude_sonnet', 'onnx_offline',
  'birdnet_lite', 'onnx_efficientnet_lite0', 'camera_trap_megadetector', 'phi_vision',
  'webllm_phi35_vision', 'onnx_gemma4_vision', 'speciesnet_distilled',
  'bedrock', 'openai', 'azure_openai', 'gemini', 'vertex_ai',
] as const;

/** The allowlisted constant for a source name, or null for anything unknown. */
export function knownSource(s: unknown): (typeof KNOWN_SOURCES)[number] | null {
  return KNOWN_SOURCES.find((k) => k === s) ?? null;
}

/** A non-negative safe integer, or null. */
export function cleanCount(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** A rate in [0, 1], or null. */
export function cleanRate(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

/** YYYY-MM-DD rebuilt from its integer parts, or null. */
export function cleanIsoDate(v: unknown): string | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

const COUNTRY_PAGE = 1000;
const COUNTRY_MAX_PAGES = 50;

/**
 * Reads every public metric with the anon key. Each value that cannot be
 * read (error, unexpected shape) is null. Never throws.
 */
export async function fetchPublicMetrics(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PublicMetrics> {
  const url = baseUrl.replace(/\/$/, '');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };

  async function count(resource: string): Promise<number | null> {
    try {
      const res = await fetchImpl(`${url}/rest/v1/${resource}`, {
        method: 'HEAD',
        headers: { ...headers, Prefer: 'count=exact', Range: '0-0' },
      });
      if (!res.ok && res.status !== 206) return null;
      const m = res.headers.get('content-range')?.match(/\/(\d+)$/);
      return m ? cleanCount(m[1]) : null;
    } catch {
      return null;
    }
  }

  async function json(resource: string, extra: Record<string, string> = {}): Promise<unknown[] | null> {
    try {
      const res = await fetchImpl(`${url}/rest/v1/${resource}`, { headers: { ...headers, ...extra } });
      if (!res.ok) return null;
      const body: unknown = await res.json();
      return Array.isArray(body) ? body : null;
    } catch {
      return null;
    }
  }

  async function countries(): Promise<number | null> {
    const rows: Array<{ country_code?: string | null }> = [];
    for (let page = 0; page < COUNTRY_MAX_PAGES; page++) {
      const from = page * COUNTRY_PAGE;
      // observations has no country column; places do, with a denormalized
      // obs_count, and they are publicly readable.
      const batch = await json('places?select=country_code&obs_count=gt.0&country_code=not.is.null&order=id', {
        Range: `${from}-${from + COUNTRY_PAGE - 1}`,
      });
      if (batch === null) return null;
      for (const r of batch) rows.push({ country_code: typeof (r as { country_code?: unknown })?.country_code === 'string' ? (r as { country_code: string }).country_code : null });
      if (batch.length < COUNTRY_PAGE) return countDistinctCountries(rows);
    }
    return null; // too many rows to scan honestly; say "no data" rather than undercount
  }

  const [stats, observations, researchGrade, nCountries, accuracy] = await Promise.all([
    json('mv_platform_stats?select=total_species,total_observers'),
    count('observations?select=id&sync_status=eq.synced'),
    count('identifications?select=id,observations!inner(sync_status)&is_primary=eq.true&is_research_grade=eq.true&observations.sync_status=eq.synced'),
    countries(),
    json('ai_accuracy_public?select=iso_week,source,n,n_exact,exact_rate&order=iso_week.desc&limit=50'),
  ]);

  type RawAcc = { iso_week?: unknown; source?: unknown; n?: unknown; n_exact?: unknown; exact_rate?: unknown };
  const raw = (accuracy ?? []) as RawAcc[];
  const latestWeek = cleanIsoDate(raw[0]?.iso_week);
  const rows: AiAccuracyRow[] = [];
  for (const r of raw) {
    if (latestWeek === null || cleanIsoDate(r.iso_week) !== latestWeek) continue;
    const source = knownSource(r.source);
    const n = cleanCount(r.n);
    const nExact = cleanCount(r.n_exact);
    if (source === null || n === null || nExact === null) continue;
    rows.push({ source, n, n_exact: nExact, exact_rate: cleanRate(r.exact_rate) });
  }

  const s = (stats?.[0] ?? {}) as { total_species?: unknown; total_observers?: unknown };
  const m: PublicMetrics = {
    generated_at: new Date().toISOString(),
    observations,
    species: cleanCount(s.total_species),
    observers: cleanCount(s.total_observers),
    research_grade: researchGrade,
    countries: nCountries,
    ai_accuracy_week: latestWeek,
    ai_accuracy: publishableAccuracy(rows),
  };
  const anyValue = [m.observations, m.species, m.observers, m.research_grade, m.countries].some((v) => v !== null)
    || m.ai_accuracy.length > 0;
  if (!anyValue) m.generated_at = null;
  return m;
}

let memo: Promise<PublicMetrics> | null = null;

/** Once per build (EN and ES pages share it); EMPTY_METRICS without env. */
export function getPublicMetrics(url: string | undefined, key: string | undefined): Promise<PublicMetrics> {
  if (!url || !key) return Promise.resolve(EMPTY_METRICS);
  memo ??= fetchPublicMetrics(url, key).then((m) => {
    // Counts only, for verifying a production build from its log.
    console.warn(`[public-metrics] obs=${m.observations ?? 'n/a'} species=${m.species ?? 'n/a'} observers=${m.observers ?? 'n/a'} rg=${m.research_grade ?? 'n/a'} countries=${m.countries ?? 'n/a'} ai_sources=${m.ai_accuracy.length}`);
    return m;
  });
  return memo;
}

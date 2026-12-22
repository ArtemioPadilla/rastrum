/**
 * Recent rainfall for kairos-fire's after-rain prompt.
 *
 * Open-Meteo is asked about grid cells, never about a person's point: the
 * cell is coarsePoint() of the user's last observation, and its key is the
 * one value both the cache write and the cache read use. `weather_snapshots`
 * keeps one row per fetch (the 12-hour total at that moment) in the column
 * still named geohash5; a row younger than an hour is reused, and rows older
 * than 48 hours are deleted by the same run.
 *
 * Weather data by Open-Meteo.com (CC BY 4.0).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { coarsePoint } from './coarse-point.ts';

export const RAIN_WINDOW_HOURS = 12;
export const RAIN_CACHE_MS = 60 * 60 * 1_000;
export const RAIN_KEEP_MS = 48 * 60 * 60 * 1_000;
/** Cells fetched from Open-Meteo in one run; the rest wait for the next run. */
export const MAX_RAIN_CELLS_PER_RUN = 40;
/** Coordinates per Open-Meteo request. */
const CELLS_PER_REQUEST = 20;
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

export function rainCellKey(point: { lat: number; lng: number }): string {
  const c = coarsePoint(point);
  return `${c.lat.toFixed(1)},${c.lng.toFixed(1)}`;
}

function parseKey(key: string): { lat: string; lng: string } {
  const [lat, lng] = key.split(',');
  return { lat, lng };
}

export interface RainLookup {
  /** mm of rain in the last 12 h, per cell that has an answer */
  mm: Map<string, number>;
  cached: number;
  fetched: number;
  /** cells Open-Meteo did not answer for */
  failed: number;
  /** cells left for a later run by MAX_RAIN_CELLS_PER_RUN */
  capped: number;
  /** a read, write or delete on weather_snapshots failed */
  cacheErrors: number;
  pruned: boolean;
}

interface HourlyAnswer {
  hourly?: { time?: number[]; precipitation?: Array<number | null> };
}

/**
 * Sum of the hourly precipitation Open-Meteo returned for the past
 * RAIN_WINDOW_HOURS (each value is the hour ending at its stamp). null when
 * the answer has no values: missing data is unknown, not dry.
 */
export function sumWindow(answer: HourlyAnswer, now: Date): number | null {
  const time = answer.hourly?.time;
  const mm = answer.hourly?.precipitation;
  if (!Array.isArray(time) || !Array.isArray(mm) || time.length !== mm.length) return null;
  let total = 0, values = 0;
  for (let i = 0; i < time.length; i++) {
    if (time[i] > now.getTime() / 1000 || typeof mm[i] !== 'number') continue;
    total += mm[i] as number;
    values++;
  }
  return values === 0 ? null : Math.round(total * 100) / 100;
}

/** Wait before the one retry of a chunk that failed for a passing reason. */
const RETRY_DELAY_MS = 2_000;

/** null: no usable answer; retry says whether the reason may pass. */
type ChunkResult = { mm: Map<string, number> } | { mm: null; retry: boolean };

async function fetchChunkOnce(keys: string[], now: Date, fetchImpl: typeof fetch): Promise<ChunkResult> {
  const pts = keys.map(parseKey);
  const params = new URLSearchParams({
    latitude: pts.map((p) => p.lat).join(','),
    longitude: pts.map((p) => p.lng).join(','),
    hourly: 'precipitation',
    past_hours: String(RAIN_WINDOW_HOURS),
    forecast_hours: '0',
    timeformat: 'unixtime',
    timezone: 'GMT',
  });
  try {
    const r = await fetchImpl(`${FORECAST_URL}?${params}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) {
      await r.body?.cancel();
      return { mm: null, retry: r.status === 429 || r.status >= 500 };
    }
    const body = await r.json() as HourlyAnswer | HourlyAnswer[];
    const answers = Array.isArray(body) ? body : [body];
    if (answers.length !== keys.length) return { mm: null, retry: false };
    const out = new Map<string, number>();
    keys.forEach((k, i) => {
      const total = sumWindow(answers[i], now);
      if (total !== null) out.set(k, total);
    });
    return { mm: out };
  } catch {
    // Timeout or network error.
    return { mm: null, retry: true };
  }
}

/**
 * One retry after RETRY_DELAY_MS for a timeout, network error, 429 or 5xx:
 * the run is every 15 minutes and one hiccup should not read as a failure.
 */
async function fetchChunk(keys: string[], now: Date, fetchImpl: typeof fetch, retryDelayMs: number): Promise<Map<string, number> | null> {
  const first = await fetchChunkOnce(keys, now, fetchImpl);
  if (first.mm || !first.retry) return first.mm;
  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  return (await fetchChunkOnce(keys, now, fetchImpl)).mm;
}

export async function rainfallForCells(
  db: SupabaseClient,
  cells: string[],
  now: Date,
  opts: { fetchImpl?: typeof fetch; maxCells?: number; retryDelayMs?: number } = {},
): Promise<RainLookup> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxCells = opts.maxCells ?? MAX_RAIN_CELLS_PER_RUN;
  const out: RainLookup = { mm: new Map(), cached: 0, fetched: 0, failed: 0, capped: 0, cacheErrors: 0, pruned: false };

  const { error: pruneErr } = await db
    .from('weather_snapshots')
    .delete()
    .lt('recorded_at', new Date(now.getTime() - RAIN_KEEP_MS).toISOString());
  if (pruneErr) out.cacheErrors++; else out.pruned = true;

  const wanted = [...new Set(cells)].sort();
  if (wanted.length === 0) return out;

  const { data, error } = await db
    .from('weather_snapshots')
    .select('geohash5, precipitation_mm, recorded_at')
    .in('geohash5', wanted)
    .gte('recorded_at', new Date(now.getTime() - RAIN_CACHE_MS).toISOString())
    .order('recorded_at', { ascending: false })
    .returns<Array<{ geohash5: string; precipitation_mm: number | string; recorded_at: string }>>();
  if (error) out.cacheErrors++;
  for (const row of data ?? []) {
    if (!out.mm.has(row.geohash5)) out.mm.set(row.geohash5, Number(row.precipitation_mm));
  }
  out.cached = out.mm.size;

  const missing = wanted.filter((k) => !out.mm.has(k));
  // Past the cap, start each run at a different place in the list, so cells
  // at the end are reached too, not only those that expire first.
  const start = missing.length > maxCells
    ? (Math.floor(now.getTime() / (15 * 60 * 1_000)) * maxCells) % missing.length
    : 0;
  const toFetch = [...missing.slice(start), ...missing.slice(0, start)].slice(0, maxCells);
  out.capped = missing.length - toFetch.length;

  const rows: Array<{ geohash5: string; precipitation_mm: number; recorded_at: string }> = [];
  for (let i = 0; i < toFetch.length; i += CELLS_PER_REQUEST) {
    const chunk = toFetch.slice(i, i + CELLS_PER_REQUEST);
    const got = await fetchChunk(chunk, now, fetchImpl, opts.retryDelayMs ?? RETRY_DELAY_MS);
    for (const k of chunk) {
      const mm = got?.get(k);
      if (mm === undefined) { out.failed++; continue; }
      out.mm.set(k, mm);
      out.fetched++;
      rows.push({ geohash5: k, precipitation_mm: mm, recorded_at: now.toISOString() });
    }
  }
  if (rows.length) {
    const { error: insErr } = await db.from('weather_snapshots').insert(rows);
    if (insErr) out.cacheErrors++;
  }
  return out;
}

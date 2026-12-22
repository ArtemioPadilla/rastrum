/**
 * /functions/v1/enrich-environment — backfill weather + lunar context for an
 * observation. Pulls from OpenMeteo (free, CC BY 4.0) and computes lunar
 * illumination locally.
 *
 * Invoked by the sync engine after an observation upserts; idempotent (UPSERTs
 * the same observation row).
 *
 * The location is read with readPoint(): PostgREST returns a geography
 * column as EWKB hex, which the earlier GeoJSON-only read never matched, so
 * every call ended at 422 and no observation got weather or moon data.
 * Failures (lookup, unreadable location, weather service, update) are
 * written to function_errors with codes and statuses only; a weather
 * failure still saves the lunar data.
 *
 * Nightly batch ({"batch": true}, X-Cron-Secret only, pg_cron
 * 'enrich-environment-nightly'): up to 50 synced observations with no moon
 * data or no weather, least-tried first, then oldest. Weather is fetched
 * once per (coarse cell, date). Every row tried gets a row in
 * environment_enrichment_attempts; after 5 attempts it leaves the queue, so
 * a row that cannot be enriched does not hold it. A weather-service outage
 * (5xx, 429, timeout) for the whole run is not counted against the rows and
 * makes the run 502; one that hit only some requests is counted.
 *
 * Auth (in-code; the gateway does not verify JWTs for this function, so
 * pg_cron can reach it): two accepted caller shapes.
 *   1. User JWT (Authorization: Bearer <access_token>) — the sync engine's
 *      supabase.functions.invoke path. The JWT is verified via auth.getUser
 *      and the observation must belong to that user; otherwise any
 *      authenticated caller could overwrite weather/moon columns on
 *      arbitrary rows and use the function as an OpenMeteo amplifier.
 *   2. X-Cron-Secret header — for server-side callers (other EFs / cron),
 *      validated against CRON_SECRET like every cron-only function.
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { withErrorReporting, recordFunctionError } from '../_shared/error-reporter.ts';
import { coarsePoint } from '../_shared/coarse-point.ts';
import { readPoint } from '../_shared/geo.ts';
import { lunarPhaseAt } from '../_shared/moon.ts';

type Req = { observation_id?: string; batch?: boolean };

export const BATCH_LIMIT = 50;
const BATCH_DEADLINE_MS = 80_000;
const FN = 'enrich-environment';

interface DailyWeather { precip24: number | null; tempMean: number | null }
/** ok with weather null: the service answered without values for that day. */
type WeatherAnswer =
  | { ok: true; weather: DailyWeather | null }
  | { ok: false; code: 'weather_http_error' | 'weather_fetch_failed'; status?: number; err?: unknown; outage: boolean };

/**
 * Daily weather for one coarse cell and UTC date. Open-Meteo is a third
 * party: it never gets the precise point. The archive lags a few days
 * behind; recent dates come from the forecast API, which serves the recent
 * past. Both are CC BY 4.0. Daily totals in GMT, so the day matches
 * observed_at's UTC date.
 */
async function fetchDailyWeather(cell: { lat: number; lng: number }, date: string, ageDays: number): Promise<WeatherAnswer> {
  const weatherUrl = new URL(ageDays < 7
    ? 'https://api.open-meteo.com/v1/forecast'
    : 'https://archive-api.open-meteo.com/v1/archive');
  weatherUrl.searchParams.set('latitude', String(cell.lat));
  weatherUrl.searchParams.set('longitude', String(cell.lng));
  weatherUrl.searchParams.set('start_date', date);
  weatherUrl.searchParams.set('end_date', date);
  weatherUrl.searchParams.set('daily', 'precipitation_sum,temperature_2m_mean');
  weatherUrl.searchParams.set('timezone', 'GMT');
  try {
    const r = await fetch(weatherUrl, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) {
      await r.body?.cancel();
      return { ok: false, code: 'weather_http_error', status: r.status, outage: r.status >= 500 || r.status === 429 };
    }
    const j = await r.json() as { daily?: { precipitation_sum?: unknown[]; temperature_2m_mean?: unknown[] } };
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const precip24 = num(j.daily?.precipitation_sum?.[0]);
    const tempMean = num(j.daily?.temperature_2m_mean?.[0]);
    // A day the service has no data for yet answers 200 with nulls: not weather.
    return { ok: true, weather: precip24 !== null || tempMean !== null ? { precip24, tempMean } : null };
  } catch (e) {
    return { ok: false, code: 'weather_fetch_failed', err: e, outage: true };
  }
}

function environmentPatch(observedAt: Date, weather: DailyWeather | null): Record<string, unknown> {
  const lunar = lunarPhaseAt(observedAt);
  const patch: Record<string, unknown> = {
    moon_phase: lunar.phase,
    moon_illumination: lunar.illumination,
    updated_at: new Date().toISOString(),
  };
  if (weather) {
    patch.precipitation_24h_mm = weather.precip24;
    patch.temp_celsius = weather.tempMean;
    patch.post_rain_flag = weather.precip24 != null && weather.precip24 > 5;
  }
  return patch;
}

interface QueueRow { id: string; observed_at: string; location: unknown; attempts: number; needs_weather: boolean }
type Db = ReturnType<typeof createClient>;

/**
 * The run's mark for the ops heartbeat (scripts/sql/heartbeat-stale-artefacts.sql):
 * one api_usage row per day, written by a run that did its work (an empty
 * queue counts; a failed queue read, an outage or a failed write does not),
 * so a job that keeps failing goes stale there too. Counts only. Hidden from
 * the console's API-quota view.
 */
export const RUN_MARK_PROVIDER = 'open-meteo-enrich';

async function markRun(db: Db, now: Date, requests: number, counts: Record<string, number>): Promise<boolean> {
  const { error } = await db.from('api_usage').upsert({
    date: now.toISOString().slice(0, 10),
    provider: RUN_MARK_PROVIDER,
    used: requests,
    raw: counts,
    recorded_at: now.toISOString(),
  }, { onConflict: 'date,provider' });
  if (error) await recordFunctionError(FN, 'run_mark_failed', { err: error.message });
  return !error;
}

async function runBatch(db: Db, now: Date): Promise<Response> {
  const json = (body: unknown, status = 200) => corsResponse(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const { data, error } = await db.rpc('environment_backfill_queue', { p_limit: BATCH_LIMIT });
  if (error) {
    await recordFunctionError(FN, 'queue_read_failed', { err: error.message });
    return json({ error: 'queue_read_failed' }, 500);
  }
  const rows = (data ?? []) as QueueRow[];

  // One weather request per (cell, date), shared by the rows in it.
  const groups = new Map<string, { cell: { lat: number; lng: number }; date: string; ageDays: number; answer?: WeatherAnswer }>();
  const plan = rows.map((row) => {
    const point = readPoint(row.location);
    const observedAt = new Date(row.observed_at);
    if (!point || Number.isNaN(observedAt.getTime())) return { row, observedAt, key: null as string | null, unreadable: true };
    const cell = coarsePoint(point);
    const date = observedAt.toISOString().slice(0, 10);
    const ageDays = (now.getTime() - observedAt.getTime()) / 86_400_000;
    let key: string | null = null;
    if (row.needs_weather && ageDays >= -1) {
      key = `${cell.lat},${cell.lng}|${date}`;
      if (!groups.has(key)) groups.set(key, { cell, date, ageDays });
    }
    return { row, observedAt, key, unreadable: false };
  });
  // Requests run one at a time; stop asking after 3 outages in a row or past
  // the deadline (pg_cron waits 120 s), so the run still records and answers.
  const deadline = Date.now() + BATCH_DEADLINE_MS;
  let outagesInARow = 0, notAsked = 0;
  for (const g of groups.values()) {
    if (outagesInARow >= 3 || Date.now() > deadline) {
      g.answer = { ok: false, code: 'weather_fetch_failed', outage: true };
      notAsked++;
      continue;
    }
    g.answer = await fetchDailyWeather(g.cell, g.date, g.ageDays);
    outagesInARow = !g.answer.ok && g.answer.outage ? outagesInARow + 1 : 0;
  }
  // An outage that hit only some requests says something about those rows
  // (a cell or date the service keeps failing on): count it against them.
  const serviceUp = [...groups.values()].some((g) => g.answer?.ok);

  const c = { processed: rows.length, weather_requests: groups.size - notAsked, weather_not_asked: notAsked, weather_filled: 0, moon_filled: 0, no_weather: 0, weather_failed: 0, weather_outage: 0, location_unreadable: 0, update_failed: 0, attempt_write_failed: 0 };
  for (const p of plan) {
    let outcome: string;
    let counts = true;
    if (p.unreadable) {
      outcome = 'location_unreadable';
      c.location_unreadable++;
    } else {
      const answer = p.key ? groups.get(p.key)!.answer! : null;
      const weather = answer?.ok ? answer.weather : null;
      const { error: upErr } = await db.from('observations').update(environmentPatch(p.observedAt, weather)).eq('id', p.row.id);
      if (upErr) {
        // A database error says nothing about the row.
        outcome = 'update_failed';
        c.update_failed++;
        counts = false;
      } else {
        c.moon_filled++;
        if (weather) { c.weather_filled++; outcome = 'ok'; }
        else if (!p.row.needs_weather) outcome = 'ok';
        else if (!answer) { outcome = 'no_weather'; c.no_weather++; }
        else if (answer.ok) { outcome = 'no_weather'; c.no_weather++; }
        else {
          outcome = answer.outage ? 'weather_outage' : 'weather_failed';
          if (answer.outage) { c.weather_outage++; counts = serviceUp; } else c.weather_failed++;
        }
      }
    }
    // A run-wide outage or a failed write is not counted against the row.
    const { error: attErr } = await db.from('environment_enrichment_attempts').upsert({
      observation_id: p.row.id,
      attempts: p.row.attempts + (counts ? 1 : 0),
      last_attempt_at: now.toISOString(),
      last_outcome: outcome,
    }, { onConflict: 'observation_id' });
    if (attErr) c.attempt_write_failed++;
  }

  const outages = [...groups.values()].filter((g) => g.answer && !g.answer.ok && g.answer.outage).length;
  if (outages > 0) await recordFunctionError(FN, 'weather_outage', { severity: 'error', context: { requests: outages } });
  if (c.weather_failed > 0) await recordFunctionError(FN, 'weather_http_error', { severity: 'warn', context: { rows: c.weather_failed } });
  if (c.update_failed > 0) await recordFunctionError(FN, 'observation_update_failed', { context: { rows: c.update_failed } });
  if (c.attempt_write_failed > 0) await recordFunctionError(FN, 'attempt_write_failed', { context: { rows: c.attempt_write_failed } });
  if (c.location_unreadable > 0) await recordFunctionError(FN, 'location_unreadable', { severity: 'warn', context: { rows: c.location_unreadable } });

  // Not 2xx when the run could not do its work: the ops heartbeat alerts on it.
  const workFailed = outages > 0 || c.update_failed > 0 || c.attempt_write_failed > 0;
  const marked = workFailed ? false : await markRun(db, now, c.weather_requests, c);
  const failed = workFailed || !marked;
  return json({ ok: !failed, ...c }, failed ? 502 : 200);
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-rastrum-build',
  'Access-Control-Max-Age': '86400',
};

function corsResponse(body: BodyInit | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(body, { ...init, headers });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') return corsResponse('Method not allowed', { status: 405 });
  let body: Req;
  try {
    body = (await req.json()) as Req;
  } catch {
    return corsResponse('Invalid JSON', { status: 400 });
  }
  if (body?.batch === true) {
    if (req.headers.get('x-cron-secret') === null) return corsResponse('Batch needs X-Cron-Secret', { status: 403 });
    const denied = requireCronSecret(req);
    if (denied) return corsResponse(await denied.text(), { status: denied.status });
    const url = Deno.env.get('SUPABASE_URL');
    const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !role) return corsResponse('Function not configured', { status: 500 });
    return runBatch(createClient(url, role), new Date());
  }
  if (!body?.observation_id) return corsResponse('Missing observation_id', { status: 400 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.observation_id))) {
    return corsResponse('Invalid observation_id', { status: 400 });
  }

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !role || !anonKey) return corsResponse('Function not configured', { status: 500 });

  let callerId: string | null = null;
  if (req.headers.get('x-cron-secret') !== null) {
    const denied = requireCronSecret(req);
    if (denied) return corsResponse(await denied.text(), { status: denied.status });
  } else {
    const jwt = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!jwt) return corsResponse('Missing Authorization header', { status: 401 });
    const authClient = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const { data: { user }, error: authErr } = await authClient.auth.getUser();
    if (authErr || !user) return corsResponse('Invalid token', { status: 401 });
    callerId = user.id;
  }

  const db = createClient(url, role);

  const { data: obs, error: obsErr } = await db
    .from('observations')
    .select('id, observed_at, location, observer_id')
    .eq('id', body.observation_id)
    .maybeSingle();
  if (obsErr) {
    await recordFunctionError(FN, 'observation_lookup_failed', { actorId: callerId, err: obsErr.message });
    return corsResponse('Observation lookup failed', { status: 500 });
  }
  if (!obs) return corsResponse('Observation not found', { status: 404 });
  if (callerId && obs.observer_id !== callerId) {
    return corsResponse('Forbidden — not your observation', { status: 403 });
  }

  const point = readPoint(obs.location);
  if (!point) {
    if (obs.location != null) {
      await recordFunctionError(FN, 'location_unreadable', {
        severity: 'warn', actorId: callerId, context: { shape: typeof obs.location },
      });
    }
    return corsResponse('No location', { status: 422 });
  }

  const observedAt = new Date(obs.observed_at);
  const date = observedAt.toISOString().slice(0, 10);
  const ageDays = (Date.now() - observedAt.getTime()) / 86_400_000;

  // A weather failure is recorded; the lunar data is saved regardless, and
  // weather columns are only written when the service answered.
  let weather: DailyWeather | null = null;
  if (ageDays >= -1) {
    const answer = await fetchDailyWeather(coarsePoint(point), date, ageDays);
    if (answer.ok) weather = answer.weather;
    else if (answer.code === 'weather_http_error') {
      await recordFunctionError(FN, 'weather_http_error', { severity: 'warn', actorId: callerId, context: { status: answer.status } });
    } else {
      await recordFunctionError(FN, 'weather_fetch_failed', { severity: 'warn', actorId: callerId, err: answer.err });
    }
  }

  const lunar = lunarPhaseAt(observedAt);
  const patch = environmentPatch(observedAt, weather);
  const { error } = await db.from('observations').update(patch).eq('id', body.observation_id);

  if (error) {
    await recordFunctionError(FN, 'observation_update_failed', { actorId: callerId, err: error.message });
    return corsResponse('Update failed', { status: 500 });
  }
  return corsResponse(JSON.stringify({ ok: true, lunar, weather: weather !== null }), {
    headers: { 'content-type': 'application/json' },
  });
}

serve(withErrorReporting('enrich-environment', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

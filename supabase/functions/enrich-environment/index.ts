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
 * Auth (in-code — the edge-layer verify_jwt flag is not sufficient, and the
 * deploy flag may disable it): two accepted caller shapes.
 *   1. User JWT (Authorization: Bearer <access_token>) — the sync engine's
 *      supabase.functions.invoke path. The JWT is verified via auth.getUser
 *      and the observation must belong to that user; otherwise any
 *      authenticated caller could overwrite weather/moon columns on
 *      arbitrary rows and use the function as an OpenMeteo amplifier.
 *   2. X-Cron-Secret header — for server-side callers (other EFs / cron),
 *      validated against CRON_SECRET like every cron-only function.
 */
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { withErrorReporting, recordFunctionError } from '../_shared/error-reporter.ts';
import { readPoint } from '../_shared/geo.ts';
import { lunarPhaseAt } from '../_shared/moon.ts';

type Req = { observation_id: string };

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

  const FN = 'enrich-environment';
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

  // Open-Meteo is a third party: it gets the point on a 0.2 degree grid
  // (the coarsest privacy grid), never the precise one, whatever this
  // observation's privacy level is or will become once its ID lands. Daily
  // weather on a ~10-25 km model grid needs nothing finer.
  const CELL = 0.2;
  const round = (v: number) => Math.round(Math.round(v / CELL) * CELL * 100) / 100;
  const lat = round(point.lat);
  const lng = round(point.lng);

  // The archive lags a few days behind; recent dates come from the forecast
  // API, which serves the recent past. Both are CC BY 4.0. Daily totals in
  // GMT, so the day matches observed_at's UTC date.
  const ageDays = (Date.now() - observedAt.getTime()) / 86_400_000;
  const weatherUrl = new URL(ageDays < 7
    ? 'https://api.open-meteo.com/v1/forecast'
    : 'https://archive-api.open-meteo.com/v1/archive');
  weatherUrl.searchParams.set('latitude', String(lat));
  weatherUrl.searchParams.set('longitude', String(lng));
  weatherUrl.searchParams.set('start_date', date);
  weatherUrl.searchParams.set('end_date', date);
  weatherUrl.searchParams.set('daily', 'precipitation_sum,temperature_2m_mean');
  weatherUrl.searchParams.set('timezone', 'GMT');

  // A weather failure is recorded; the lunar data is saved regardless, and
  // weather columns are only written when the service answered.
  let weather: { precip24: number | null; tempMean: number | null } | null = null;
  if (ageDays >= -1) {
    try {
      const r = await fetch(weatherUrl, { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const j = await r.json() as { daily?: { precipitation_sum?: unknown[]; temperature_2m_mean?: unknown[] } };
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        const precip24 = num(j.daily?.precipitation_sum?.[0]);
        const tempMean = num(j.daily?.temperature_2m_mean?.[0]);
        // A day the service has no data for yet answers 200 with nulls: not weather.
        if (precip24 !== null || tempMean !== null) weather = { precip24, tempMean };
      } else {
        await r.body?.cancel();
        await recordFunctionError(FN, 'weather_http_error', {
          severity: 'warn', actorId: callerId, context: { status: r.status },
        });
      }
    } catch (e) {
      await recordFunctionError(FN, 'weather_fetch_failed', { severity: 'warn', actorId: callerId, err: e });
    }
  }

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

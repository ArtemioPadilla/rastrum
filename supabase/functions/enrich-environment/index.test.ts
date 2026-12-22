/**
 * Contract smoke tests for enrich-environment Edge Function.
 *
 * Auth model (in-code, since the edge-layer verify_jwt flag alone only
 * proves *a* valid JWT, not ownership): either a user JWT whose user owns
 * the observation, or an X-Cron-Secret matching CRON_SECRET for
 * server-side callers. Body validation stays first so a malformed request
 * fails fast regardless of credentials.
 *
 * Happy-path (real Supabase + OpenMeteo call) is skipped.
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler } from './index.ts';
import { setErrorSinkClientForTests } from '../_shared/error-reporter.ts';

function withEnv(): void {
  Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
  Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
}

Deno.test('enrich-environment: OPTIONS preflight returns 204', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
});

Deno.test('enrich-environment: rejects GET with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('enrich-environment: rejects PUT with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'PUT' }));
  assertEquals(res.status, 405);
});

Deno.test('enrich-environment: malformed JSON body → 400', async () => {
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  }));
  assertEquals(res.status, 400);
});

Deno.test('enrich-environment: missing observation_id → 400', async () => {
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }));
  assertEquals(res.status, 400);
});

Deno.test('enrich-environment: valid body without auth → 401', async () => {
  withEnv();
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ observation_id: 'a8e3f1f0-0000-4000-8000-000000000000' }),
  }));
  assertEquals(res.status, 401);
});

Deno.test('enrich-environment: wrong cron secret → 403', async () => {
  withEnv();
  Deno.env.set('CRON_SECRET', 'right-secret');
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cron-secret': 'wrong-secret' },
    body: JSON.stringify({ observation_id: 'a8e3f1f0-0000-4000-8000-000000000000' }),
  }));
  assertEquals(res.status, 403);
});

// The observation's location exactly as PostgREST returns a geography
// column: PostGIS 3.4's to_json('SRID=4326;POINT(-99.1 19.4)'::geography).
const GEOGRAPHY_HEX = '0101000020E61000006666666666C658C06666666666663340';
const OBS_ID = 'a8e3f1f0-0000-4000-8000-000000000000';

interface Seen { weatherUrl?: URL; update?: Record<string, unknown> }
const OPEN_METEO_HOSTS = new Set(['api.open-meteo.com', 'archive-api.open-meteo.com']);

// Stand-in for Supabase (auth, the observation row, the update) and Open-Meteo.
function stub(weather: (u: URL) => Response, row: Record<string, unknown> = {}) {
  const real = globalThis.fetch;
  const seen: Seen = {};
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (OPEN_METEO_HOSTS.has(u.hostname)) { seen.weatherUrl = u; return weather(u); }
    if (u.pathname === '/auth/v1/user') return json(200, { id: 'u-1', aud: 'authenticated', role: 'authenticated' });
    if (u.pathname === '/rest/v1/observations' && req.method === 'GET') {
      return json(200, { id: OBS_ID, observed_at: '2026-05-01T12:00:00Z', location: GEOGRAPHY_HEX,
                         observer_id: 'u-1', ...row });
    }
    if (u.pathname === '/rest/v1/observations' && req.method === 'PATCH') {
      seen.update = await req.json();
      return new Response(null, { status: 204 });
    }
    return json(404, {});
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

function recorder() {
  const rows: Record<string, unknown>[] = [];
  setErrorSinkClientForTests({
    from: () => ({ insert: (row: Record<string, unknown>) => { rows.push(row); return Promise.resolve({ error: null }); } }),
  });
  return rows;
}

const post = () => new Request('http://localhost/', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer user-jwt' },
  body: JSON.stringify({ observation_id: OBS_ID }),
});
const loose = { sanitizeOps: false, sanitizeResources: false };

Deno.test({ name: 'enrich-environment: a geography read as EWKB hex is enriched with weather and moon data', ...loose, fn: async () => {
  withEnv();
  const errors = recorder();
  const s = stub(() => new Response(JSON.stringify({ daily: { precipitation_sum: [7.5], temperature_2m_mean: [18.2] } }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    const res = await handler(post());
    assertEquals(res.status, 200);
    await res.body?.cancel();
    // The real point (-99.1, 19.4), on the 0.2 degree grid sent to Open-Meteo.
    assertEquals(Number(s.seen.weatherUrl?.searchParams.get('latitude')), 19.4);
    assertEquals(Number(s.seen.weatherUrl?.searchParams.get('longitude')), -99);
    assertEquals(s.seen.update?.precipitation_24h_mm, 7.5);
    assertEquals(s.seen.update?.temp_celsius, 18.2);
    assertEquals(s.seen.update?.post_rain_flag, true);
    assertEquals(typeof s.seen.update?.moon_phase, 'string');
    assertEquals(s.seen.weatherUrl?.hostname, 'archive-api.open-meteo.com');
    assertEquals(s.seen.weatherUrl?.searchParams.get('timezone'), 'GMT');
    assertEquals(errors.length, 0);
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
} });

Deno.test({ name: 'enrich-environment: a weather failure is recorded and the moon data is still saved', ...loose, fn: async () => {
  withEnv();
  const errors = recorder();
  const s = stub(() => new Response('busy', { status: 503 }));
  try {
    const res = await handler(post());
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assertEquals(typeof s.seen.update?.moon_phase, 'string');
    // A failed call writes no weather columns, so a re-run cannot erase good data.
    assertEquals('precipitation_24h_mm' in (s.seen.update ?? {}), false);
    assertEquals('post_rain_flag' in (s.seen.update ?? {}), false);
    assertEquals(errors.length, 1);
    assertEquals(errors[0].code, 'weather_http_error');
    assertEquals((errors[0].context as Record<string, unknown>).status, 503);
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
} });

const okWeather = () => new Response(JSON.stringify({ daily: { precipitation_sum: [0], temperature_2m_mean: [20] } }),
  { status: 200, headers: { 'content-type': 'application/json' } });

Deno.test({ name: 'enrich-environment: a recent observation uses the forecast API (the archive lags)', ...loose, fn: async () => {
  withEnv();
  recorder();
  const s = stub(okWeather, { observed_at: new Date(Date.now() - 3_600_000).toISOString() });
  try {
    const res = await handler(post());
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assertEquals(s.seen.weatherUrl?.hostname, 'api.open-meteo.com');
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
} });

Deno.test({ name: 'enrich-environment: the weather service gets the point on a 0.2 degree grid, never the precise one', ...loose, fn: async () => {
  withEnv();
  recorder();
  // POINT(-99.13 19.43) — PostGIS to_json of the geography.
  const s = stub(okWeather, { location: '0101000020E6100000B81E85EB51C858C0AE47E17A146E3340' });
  try {
    const res = await handler(post());
    await res.body?.cancel();
    assertEquals(s.seen.weatherUrl?.searchParams.get('latitude'), '19.4');
    assertEquals(s.seen.weatherUrl?.searchParams.get('longitude'), '-99.2');
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
} });

Deno.test({ name: 'enrich-environment: a malformed observation_id is a 400 and records nothing', ...loose, fn: async () => {
  withEnv();
  const errors = recorder();
  try {
    const res = await handler(new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer user-jwt' },
      body: JSON.stringify({ observation_id: 'x'.repeat(200) }),
    }));
    assertEquals(res.status, 400);
    await res.body?.cancel();
    assertEquals(errors.length, 0);
  } finally {
    setErrorSinkClientForTests(undefined);
  }
} });

Deno.test({ name: 'enrich-environment: a 200 without values writes no weather columns', ...loose, fn: async () => {
  withEnv();
  recorder();
  const s = stub(() => new Response(JSON.stringify({ daily: { precipitation_sum: [null], temperature_2m_mean: [null] } }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    const res = await handler(post());
    await res.body?.cancel();
    assertEquals(typeof s.seen.update?.moon_phase, 'string');
    assertEquals('precipitation_24h_mm' in (s.seen.update ?? {}), false);
    assertEquals('post_rain_flag' in (s.seen.update ?? {}), false);
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
} });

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
import { assertEquals } from '@std/assert';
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

// ── nightly batch ──

interface BatchSeen { queueArgs?: unknown; updates: Array<{ id: string; body: Record<string, unknown> }>; attempts: Record<string, unknown>[]; meteo: URL[]; marks: Record<string, unknown>[] }

function batchStub(queue: unknown[] | 'error', weather: (u: URL) => Response, opts: { failUpdate?: boolean; failMark?: boolean } = {}) {
  const real = globalThis.fetch;
  const seen: BatchSeen = { updates: [], attempts: [], meteo: [], marks: [] };
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (OPEN_METEO_HOSTS.has(u.hostname)) { seen.meteo.push(u); return weather(u); }
    if (u.pathname === '/rest/v1/rpc/environment_backfill_queue') {
      seen.queueArgs = await req.json();
      return queue === 'error' ? json(500, { message: 'x' }) : json(200, queue);
    }
    if (u.pathname === '/rest/v1/observations' && req.method === 'PATCH') {
      if (opts.failUpdate) return json(500, { message: 'x' });
      seen.updates.push({ id: (u.searchParams.get('id') ?? '').replace(/^eq\./, ''), body: await req.json() });
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/rest/v1/job_heartbeats' && req.method === 'POST') {
      if (opts.failMark) return json(500, { message: 'x' });
      const b = await req.json();
      seen.marks.push(...(Array.isArray(b) ? b : [b]));
      return new Response(null, { status: 201 });
    }
    if (u.pathname === '/rest/v1/environment_enrichment_attempts' && req.method === 'POST') {
      const b = await req.json();
      seen.attempts.push(...(Array.isArray(b) ? b : [b]));
      return new Response(null, { status: 201 });
    }
    return json(404, {});
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const batchPost = (secret = 'test-cron') => new Request('http://localhost/', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-cron-secret': secret },
  body: JSON.stringify({ batch: true }),
});
const dailyOk = () => new Response(JSON.stringify({ daily: { precipitation_sum: [2], temperature_2m_mean: [15] } }), { status: 200 });
const qrow = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, observed_at: '2026-05-01T12:00:00Z', location: GEOGRAPHY_HEX, attempts: 0, needs_weather: true, ...extra });
const ID = (n: number) => `a8e3f1f0-0000-4000-8000-00000000000${n}`;

async function runBatch(queue: unknown[] | 'error', weather: (u: URL) => Response = dailyOk, opts: { failUpdate?: boolean; failMark?: boolean } = {}) {
  withEnv();
  Deno.env.set('CRON_SECRET', 'test-cron');
  const errors = recorder();
  const s = batchStub(queue, weather, opts);
  try {
    const res = await handler(batchPost());
    return { status: res.status, body: await res.json(), seen: s.seen, errors };
  } finally {
    s.restore();
    setErrorSinkClientForTests(undefined);
  }
}

Deno.test({ name: 'enrich-environment batch: needs the cron secret (a user JWT cannot batch)', ...loose, fn: async () => {
  withEnv();
  Deno.env.set('CRON_SECRET', 'test-cron');
  const jwt = await handler(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer user-jwt' }, body: JSON.stringify({ batch: true }),
  }));
  assertEquals(jwt.status, 403);
  await jwt.body?.cancel();
  const wrong = await handler(batchPost('nope'));
  assertEquals(wrong.status, 403);
  await wrong.body?.cancel();
} });

Deno.test({ name: 'enrich-environment batch: at most 50, one weather request per (cell, date), coarse point only', ...loose, fn: async () => {
  const r = await runBatch([qrow(ID(1)), qrow(ID(2)), qrow(ID(3), { observed_at: '2026-05-02T12:00:00Z' })]);
  assertEquals(r.status, 200);
  assertEquals(r.seen.queueArgs, { p_limit: 50 });
  assertEquals(r.seen.meteo.length, 2);
  for (const u of r.seen.meteo) {
    assertEquals([u.searchParams.get('latitude'), u.searchParams.get('longitude')], ['19.4', '-99']);
  }
  assertEquals(r.seen.updates.map((x) => [x.id, x.body.precipitation_24h_mm, typeof x.body.moon_phase]), [
    [ID(1), 2, 'string'], [ID(2), 2, 'string'], [ID(3), 2, 'string'],
  ]);
  assertEquals(r.seen.attempts.map((a) => [a.attempts, a.last_outcome]), [[1, 'ok'], [1, 'ok'], [1, 'ok']]);
  assertEquals([r.body.processed, r.body.weather_filled, r.body.weather_requests], [3, 3, 2]);
} });

Deno.test({ name: 'enrich-environment batch: a row that only lacks moon data asks no weather', ...loose, fn: async () => {
  const r = await runBatch([qrow(ID(1), { needs_weather: false })]);
  assertEquals(r.seen.meteo.length, 0);
  assertEquals('precipitation_24h_mm' in r.seen.updates[0].body, false);
  assertEquals(r.seen.attempts[0].last_outcome, 'ok');
} });

Deno.test({ name: 'enrich-environment batch: an outage is a 502, saves the moon, and is not counted against rows', ...loose, fn: async () => {
  const r = await runBatch([qrow(ID(1), { attempts: 2 })], () => new Response('busy', { status: 503 }));
  assertEquals(r.status, 502);
  assertEquals(typeof r.seen.updates[0].body.moon_phase, 'string');
  assertEquals('precipitation_24h_mm' in r.seen.updates[0].body, false);
  assertEquals([r.seen.attempts[0].attempts, r.seen.attempts[0].last_outcome], [2, 'weather_outage']);
  assertEquals(r.errors.map((e) => e.code), ['weather_outage']);
} });

Deno.test({ name: 'enrich-environment batch: a row-specific failure counts an attempt, so the row stops holding the queue', ...loose, fn: async () => {
  const bad = await runBatch([qrow(ID(1), { attempts: 4 })], () => new Response('bad', { status: 400 }));
  assertEquals(bad.status, 200);
  assertEquals([bad.seen.attempts[0].attempts, bad.seen.attempts[0].last_outcome], [5, 'weather_failed']);
  const empty = await runBatch([qrow(ID(1))], () => new Response(JSON.stringify({ daily: { precipitation_sum: [null], temperature_2m_mean: [null] } }), { status: 200 }));
  assertEquals([empty.seen.attempts[0].attempts, empty.seen.attempts[0].last_outcome], [1, 'no_weather']);
  const unreadable = await runBatch([qrow(ID(1), { location: { nope: true } })]);
  assertEquals([unreadable.seen.updates.length, unreadable.seen.attempts[0].last_outcome], [0, 'location_unreadable']);
} });

Deno.test({ name: 'enrich-environment batch: a failed queue read or update is not a green run', ...loose, fn: async () => {
  const q = await runBatch('error');
  assertEquals(q.status, 500);
  assertEquals(q.errors.map((e) => e.code), ['queue_read_failed']);
  const u = await runBatch([qrow(ID(1))], dailyOk, { failUpdate: true });
  assertEquals(u.status, 502);
  assertEquals(u.seen.attempts[0].last_outcome, 'update_failed');
} });

Deno.test({ name: 'enrich-environment batch: an outage on some requests only is counted against those rows', ...loose, fn: async () => {
  const r = await runBatch([qrow(ID(1)), qrow(ID(2), { observed_at: '2026-05-02T12:00:00Z' })],
    (u) => u.searchParams.get('start_date') === '2026-05-01' ? new Response('x', { status: 500 }) : dailyOk());
  assertEquals(r.status, 502);
  assertEquals(r.seen.attempts.map((a) => [a.attempts, a.last_outcome]), [[1, 'weather_outage'], [1, 'ok']]);
} });

Deno.test({ name: 'enrich-environment batch: after 3 outages in a row it stops asking', ...loose, fn: async () => {
  const days = ['2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05'];
  const r = await runBatch(days.map((d, i) => qrow(ID(i + 1), { observed_at: `${d}T12:00:00Z` })), () => new Response('x', { status: 503 }));
  assertEquals([r.status, r.seen.meteo.length, r.body.weather_not_asked], [502, 3, 2]);
  assertEquals(r.seen.attempts.every((a) => a.attempts === 0), true);
} });

Deno.test({ name: 'enrich-environment batch: a failed update is not counted against the row', ...loose, fn: async () => {
  const u = await runBatch([qrow(ID(1), { attempts: 3 })], dailyOk, { failUpdate: true });
  assertEquals([u.seen.attempts[0].attempts, u.seen.attempts[0].last_outcome], [3, 'update_failed']);
} });

Deno.test({ name: 'enrich-environment batch: a run that did its work leaves a mark for the heartbeat; a failed one does not', ...loose, fn: async () => {
  const empty = await runBatch([]);
  assertEquals(empty.status, 200);
  assertEquals(empty.seen.marks.map((m) => [m.job, (m.detail as Record<string, number>).processed]), [['enrich-environment-nightly', 0]]);
  const two = await runBatch([qrow(ID(1)), qrow(ID(2), { observed_at: '2026-05-02T12:00:00Z' })]);
  assertEquals((two.seen.marks[0].detail as Record<string, number>).weather_requests, 2);
  const q = await runBatch('error');
  assertEquals([q.status, q.seen.marks.length], [500, 0]);
  const down = await runBatch([qrow(ID(1))], () => new Response('busy', { status: 503 }));
  assertEquals([down.status, down.seen.marks.length], [502, 0]);
  const lost = await runBatch([], dailyOk, { failMark: true });
  assertEquals(lost.status, 502);
  assertEquals(lost.errors.map((e) => e.code), ['run_mark_failed']);
} });

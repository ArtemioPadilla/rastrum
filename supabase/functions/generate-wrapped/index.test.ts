/**
 * generate-wrapped against a stand-in for Supabase Auth and PostgREST.
 *
 * Wrapped is always the signed-in person's own: the person comes from the
 * token, every read and the cache are keyed by that person, a `user_id` in
 * the query changes nothing, and a failed read is a 500 with nothing cached.
 */

import { assert, assertEquals } from '@std/assert';
import { WRAPPED_PAYLOAD_VERSION } from './stats.ts';

// The handler answers 500 before it validates anything when its env is
// missing; set it here rather than rely on a test file that ran earlier.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');

const { handler } = await import('./index.ts');

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const YEAR = new Date().getUTCFullYear();

const get = (query: string, token: string | null = 'user-jwt') =>
  new Request(`http://localhost/generate-wrapped?${query}`, {
    headers: token === null ? {} : { Authorization: token.startsWith('Basic') ? token : `Bearer ${token}` },
  });

Deno.test('generate-wrapped: no Authorization → 401', async () => {
  const res = await handler(get(`year=${YEAR}`, null));
  assertEquals(res.status, 401);
});

Deno.test('generate-wrapped: non-Bearer Authorization → 401', async () => {
  const res = await handler(get(`year=${YEAR}`, 'Basic xyz'));
  assertEquals(res.status, 401);
});

for (const [name, query] of [
  ['missing year', ''],
  ['non-numeric year', 'year=abc'],
  ['year < 2020', 'year=2019'],
  ['year > current UTC year (PR #1051)', `year=${YEAR + 1}`],
] as const) {
  Deno.test(`generate-wrapped: ${name} → 400`, async () => {
    const res = await handler(get(query));
    assertEquals(res.status, 400);
  });
}

// ── Stand-in Supabase ───────────────────────────────────────────────────────

type Call = { method: string; path: string; query: string; body: string };
type Opts = {
  user?: string | null;
  cached?: { payload: unknown; generated_at: string } | null;
  fail?: string;
  failWrite?: boolean;
  observations?: unknown[];
  timezone?: string | null;
};

function stubSupabase(opts: Opts = {}) {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const u = new URL(req.url);
    const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
    calls.push({ method: req.method, path: u.pathname, query: decodeURIComponent(u.search), body });
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
      new Response(req.method === 'HEAD' ? null : JSON.stringify(value), {
        status, headers: { 'content-type': 'application/json', ...headers },
      });
    if (u.pathname === '/auth/v1/user') {
      const user = opts.user === undefined ? ME : opts.user;
      return user ? json(200, { id: user, aud: 'authenticated', role: 'authenticated' }) : json(401, { msg: 'bad jwt' });
    }
    const table = u.pathname.replace('/rest/v1/', '');
    // fail: a table name, or 'table:METHOD' for one request kind (HEAD = a count).
    const [failTable, failMethod] = (opts.fail ?? '').split(':');
    if (opts.fail && table === failTable && req.method !== 'POST' && (!failMethod || failMethod === req.method)) {
      return json(500, { code: 'XX000', message: 'boom' });
    }
    if (table === 'wrapped_cache' && req.method === 'POST') {
      return opts.failWrite ? json(500, { code: 'XX000', message: 'boom' }) : json(201, null);
    }
    if (table === 'wrapped_cache') return json(200, opts.cached ? [opts.cached] : []);
    if (table === 'observations' && req.method === 'HEAD') {
      const n = (opts.observations ?? []).length;
      return json(200, null, { 'content-range': `0-${Math.max(n - 1, 0)}/${n}` });
    }
    if (table === 'observations') return json(200, opts.observations ?? []);
    if (table === 'user_streaks') return json(200, [{ longest_days: 12 }]);
    if (table === 'users') return json(200, [{ timezone: opts.timezone ?? null }]);
    if (table === 'dwc_export_log') return json(200, null, { 'content-range': '0-1/2' });
    return json(404, { message: `unexpected ${table}` });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const rest = (calls: Call[]) => calls.filter((c) => c.path.startsWith('/rest/v1/'));
const upserts = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.path === '/rest/v1/wrapped_cache');

const media = (url: string, thumb: string | null = null, is_primary = true) =>
  ({ url, thumbnail_url: thumb, is_primary, media_type: 'photo', deleted_at: null });
const OBS = [
  {
    id: 'o1', observed_at: `${YEAR}-03-01T07:10:00Z`, habitat: 'bosque',
    media: [media('https://media.test/o1.jpg', 'https://media.test/o1-t.jpg')],
    identifications: [{ scientific_name: 'Ara macao', is_primary: true, taxa: { common_name_es: 'Guacamaya roja', common_name_en: 'Scarlet macaw', nom059_status: 'P' } }],
    reactions: [{ count: 4 }],
  },
  {
    id: 'o2', observed_at: `${YEAR}-04-02T07:40:00Z`, habitat: 'bosque',
    media: [media('https://media.test/o2.jpg')],
    identifications: [{ scientific_name: 'Ara macao', is_primary: true, taxa: { common_name_es: 'Guacamaya roja', common_name_en: 'Scarlet macaw', nom059_status: 'P' } }],
    reactions: [{ count: 1 }],
  },
  {
    id: 'o3', observed_at: `${YEAR}-05-03T15:00:00Z`, habitat: null, media: [],
    identifications: [{ scientific_name: 'Quercus rugosa', is_primary: true, taxa: { common_name_es: 'Encino', common_name_en: null, nom059_status: null } }],
    reactions: [],
  },
];

Deno.test({ name: 'generate-wrapped: a bad token → 401 and nothing is read', ...loose, fn: async () => {
  const stub = stubSupabase({ user: null });
  try {
    const res = await handler(get(`year=${YEAR}`));
    assertEquals(res.status, 401);
    await res.body?.cancel();
    assertEquals(rest(stub.calls), []);
  } finally { stub.restore(); }
} });

Deno.test({ name: "generate-wrapped: another person's user_id in the query still gives the caller's own Wrapped", ...loose, fn: async () => {
  const stub = stubSupabase({ observations: OBS });
  try {
    const res = await handler(get(`year=${YEAR}&user_id=${OTHER}`));
    assertEquals(res.status, 200);
    await res.json();
    const reads = rest(stub.calls).filter((c) => c.method !== 'POST');
    assertEquals(reads.map((c) => c.path).sort(), [
      '/rest/v1/dwc_export_log', '/rest/v1/observations', '/rest/v1/observations', '/rest/v1/user_streaks', '/rest/v1/users', '/rest/v1/wrapped_cache',
    ]);
    for (const c of reads) {
      assert(c.query.includes(ME), `${c.path} is not keyed by the caller: ${c.query}`);
      assert(!c.query.includes(OTHER), `${c.path} used the query's user_id`);
    }
    const [write] = upserts(stub.calls);
    assertEquals(JSON.parse(write.body).user_id, ME);
  } finally { stub.restore(); }
} });

Deno.test({ name: 'generate-wrapped: the year is built from the caller\'s observations and cached under them', ...loose, fn: async () => {
  const stub = stubSupabase({ observations: OBS });
  try {
    const res = await handler(get(`year=${YEAR}`));
    assertEquals(res.headers.get('x-cache'), 'MISS');
    const body = await res.json();
    assertEquals(body.version, WRAPPED_PAYLOAD_VERSION);
    assertEquals(body.total_observations, 3);
    assertEquals(body.total_species, 2);
    assertEquals(body.top_species.map((t: { scientific_name: string; count: number; thumbnail_url: string | null }) => [t.scientific_name, t.count, t.thumbnail_url]), [
      ['Ara macao', 2, 'https://media.test/o1-t.jpg'],
      ['Quercus rugosa', 1, null],
    ]);
    assertEquals(body.habitats, [{ habitat: 'bosque', count: 2 }]);
    // 07:10 and 07:40 UTC; no timezone set, so Mexico City: 01:xx.
    assertEquals(body.peak_hour, 1);
    assertEquals(body.top_photo_obs_id, 'o1');
    assertEquals(body.top_photo_url, 'https://media.test/o1.jpg');
    assertEquals(body.threatened_species_count, 1);
    assertEquals(body.longest_streak_days, 12);
    assertEquals(body.dwc_export_count, 2);
    const obsRead = rest(stub.calls).find((c) => c.method === 'GET' && c.path === '/rest/v1/observations')!;
    assert(obsRead.query.includes('media_files('), 'photos come from media_files');
    const [write] = upserts(stub.calls);
    const row = JSON.parse(write.body);
    assertEquals([row.user_id, row.year, row.payload.version], [ME, YEAR, WRAPPED_PAYLOAD_VERSION]);
  } finally { stub.restore(); }
} });

for (const table of ['wrapped_cache', 'users', 'observations:HEAD', 'observations:GET', 'user_streaks', 'dwc_export_log']) {
  Deno.test({ name: `generate-wrapped: a failed read of ${table} → 500 and nothing is cached`, ...loose, fn: async () => {
    const stub = stubSupabase({ observations: OBS, fail: table });
    try {
      const res = await handler(get(`year=${YEAR}`));
      assertEquals(res.status, 500);
      await res.body?.cancel();
      assertEquals(upserts(stub.calls), []);
    } finally { stub.restore(); }
  } });
}

Deno.test({ name: 'generate-wrapped: a fresh payload of this version is served from the cache', ...loose, fn: async () => {
  const payload = { version: WRAPPED_PAYLOAD_VERSION, year: YEAR, total_observations: 41 };
  const stub = stubSupabase({ cached: { payload, generated_at: new Date().toISOString() } });
  try {
    const res = await handler(get(`year=${YEAR}`));
    assertEquals(res.headers.get('x-cache'), 'HIT');
    assertEquals((await res.json()).total_observations, 41);
    assertEquals(rest(stub.calls).map((c) => c.path), ['/rest/v1/wrapped_cache']);
  } finally { stub.restore(); }
} });

Deno.test({ name: 'generate-wrapped: a payload cached by an older version is rebuilt', ...loose, fn: async () => {
  const stub = stubSupabase({
    observations: OBS,
    cached: { payload: { year: YEAR, total_observations: 0 }, generated_at: new Date().toISOString() },
  });
  try {
    const res = await handler(get(`year=${YEAR}`));
    assertEquals(res.headers.get('x-cache'), 'MISS');
    assertEquals((await res.json()).total_observations, 3);
    assertEquals(upserts(stub.calls).length, 1);
  } finally { stub.restore(); }
} });

Deno.test({ name: 'generate-wrapped: a failed cache write still returns the figures', ...loose, fn: async () => {
  const stub = stubSupabase({ observations: OBS, failWrite: true });
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (msg: string) => { warned.push(msg); };
  try {
    const res = await handler(get(`year=${YEAR}`));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).total_observations, 3);
    assertEquals(upserts(stub.calls).length, 1);
    assertEquals(warned, ['[generate-wrapped] cache write failed']);
  } finally { stub.restore(); console.warn = warn; }
} });

Deno.test({ name: "generate-wrapped: the year and the peak hour are in the person's timezone", ...loose, fn: async () => {
  const stub = stubSupabase({ observations: OBS, timezone: 'Europe/Madrid' });
  try {
    const res = await handler(get(`year=${YEAR}`));
    const body = await res.json();
    // In Madrid: 08:10 (1 March, CET), 09:40 (2 April, CEST), 17:00; a tie goes to the earliest hour.
    assertEquals(body.peak_hour, 8);
    const ranged = rest(stub.calls).filter((c) => c.path === '/rest/v1/observations' || c.path === '/rest/v1/dwc_export_log');
    assertEquals(ranged.length, 3);
    for (const c of ranged) {
      assert(c.query.includes(`gte.${YEAR - 1}-12-31T23:00:00.000Z`), `${c.path} starts at Madrid's new year: ${c.query}`);
      assert(c.query.includes(`lt.${YEAR}-12-31T23:00:00.000Z`), `${c.path} ends before the next one: ${c.query}`);
    }
  } finally { stub.restore(); }
} });

Deno.test({ name: 'generate-wrapped: without a timezone the year is Mexico City\'s', ...loose, fn: async () => {
  const stub = stubSupabase({ observations: OBS, timezone: null });
  try {
    await (await handler(get(`year=${YEAR}`))).json();
    const obsRead = rest(stub.calls).find((c) => c.method === 'GET' && c.path === '/rest/v1/observations')!;
    assert(obsRead.query.includes(`gte.${YEAR}-01-01T06:00:00.000Z`), obsRead.query);
    assert(obsRead.query.includes(`lt.${YEAR + 1}-01-01T06:00:00.000Z`), obsRead.query);
  } finally { stub.restore(); }
} });

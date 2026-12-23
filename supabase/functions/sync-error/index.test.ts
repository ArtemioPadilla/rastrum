import { assert, assertEquals } from '@std/assert';
import { callerKey, handler, MAX_BODY_BYTES, parseSyncErrorBody, RATE_LIMIT } from './index.ts';

const SB = 'http://supabase.test';
const ROLE = 'service-role-for-tests';
const USER = '33333333-3333-3333-3333-333333333333';
const GOOD = { user_id: USER, error_message: 'upload failed: 503', blob_count: 2, sync_attempts: 1, app_version: 'unknown' };

interface Fake {
  rateCount: number;
  /** Answer an upsert carrying a user_id with an FK violation (23503). */
  fkUnknownUser?: boolean;
  /** Answer every upsert with this Postgres error code. */
  failWith?: string;
  upserts: Array<Record<string, unknown>>;
  /** on_conflict query value and Prefer header of each upsert, in order. */
  upsertMeta: Array<{ onConflict: string | null; prefer: string }>;
  rateInserts: Array<Record<string, unknown>>;
}

const JWT = 'valid-user-jwt';

async function post(
  fake: Fake,
  body: string | Uint8Array | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; res: Response }> {
  const saved = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('SUPABASE_URL', SB);
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', ROLE);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.pathname === '/rest/v1/anon_rate_limit') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'content-range': `*/${fake.rateCount}` } });
      }
      fake.rateInserts.push(await req.json());
      return new Response(null, { status: 201 });
    }
    if (u.pathname === '/auth/v1/user') {
      return req.headers.get('authorization') === `Bearer ${JWT}`
        ? new Response(JSON.stringify({ id: USER, aud: 'authenticated' }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ msg: 'invalid' }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/rest/v1/sync_failures' && req.method === 'POST') {
      // Only upserts are expected: no look-up (GET) or update (PATCH) path.
      const row = await req.json() as Record<string, unknown>;
      fake.upserts.push(row);
      fake.upsertMeta.push({ onConflict: u.searchParams.get('on_conflict'), prefer: req.headers.get('prefer') ?? '' });
      const code = fake.failWith ?? (fake.fkUnknownUser && row.user_id !== null ? '23503' : null);
      if (code) {
        return new Response(JSON.stringify({ code, message: 'db error' }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      return new Response(null, { status: 201 });
    }
    throw new Error(`unexpected fetch ${req.method} ${u.href}`);
  };
  try {
    const res = await handler(new Request('http://localhost/functions/v1/sync-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7', origin: 'https://rastrum.org', ...headers },
      body,
    }));
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {}, res };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const fresh = (over: Partial<Fake> = {}): Fake => ({ rateCount: 0, upserts: [], upsertMeta: [], rateInserts: [], ...over });
const stored = (f: Fake) => f.upserts;

Deno.test('sync-error: a valid anonymous beacon is stored, the reply echoes nothing', async () => {
  const f = fresh();
  const r = await post(f, JSON.stringify(GOOD));
  assertEquals(r.status, 200);
  assertEquals(r.json, { ok: true });
  assertEquals(f.upserts.length, 1);
  assertEquals(f.upserts[0].error_message, 'upload failed: 503');
});

Deno.test('sync-error: without a JWT the body user_id is not trusted (stored as NULL)', async () => {
  const f = fresh();
  await post(f, JSON.stringify(GOOD));
  assertEquals(stored(f).map((r) => r.user_id), [null]);
});

Deno.test('sync-error: a valid user JWT attributes the row to that user', async () => {
  const f = fresh();
  const r = await post(f, JSON.stringify({ ...GOOD, user_id: null }), { authorization: `Bearer ${JWT}` });
  assertEquals(r.status, 200);
  assertEquals(f.upserts.map((x) => x.user_id), [USER]);
  const forged = fresh();
  await post(forged, JSON.stringify(GOOD), { authorization: 'Bearer forged' });
  assertEquals(stored(forged).map((x) => x.user_id), [null]);
});

Deno.test('sync-error: an anonymous report is one upsert on the NULLS NOT DISTINCT key', async () => {
  const f = fresh();
  const r = await post(f, JSON.stringify(GOOD));
  assertEquals(r.status, 200);
  assertEquals(f.upserts.map((x) => x.user_id), [null]);
  assertEquals(f.upsertMeta.length, 1);
  assertEquals(f.upsertMeta[0].onConflict, 'user_id,error_hash,failure_day');
  assert(f.upsertMeta[0].prefer.includes('resolution=merge-duplicates'), f.upsertMeta[0].prefer);
});

Deno.test('sync-error: a database error on the upsert → 500 insert_failed', async () => {
  for (const code of ['23505', '42501']) {
    const f = fresh({ failWith: code });
    const r = await post(f, JSON.stringify(GOOD));
    assertEquals(r.status, 500);
    assertEquals(r.json, { error: 'insert_failed' });
    assertEquals(f.upserts.length, 1);
  }
});

Deno.test('sync-error: the rate-limit row holds a keyed hash, never the IP', async () => {
  const f = fresh();
  await post(f, JSON.stringify(GOOD));
  assertEquals(f.rateInserts.length, 1);
  assertEquals(f.rateInserts[0].endpoint, 'sync-error');
  assertEquals(f.rateInserts[0].ip, await callerKey('203.0.113.7', ROLE));
  assert(!JSON.stringify(f.rateInserts).includes('203.0.113.7'));
  assert(!JSON.stringify(stored(f)).includes('203.0.113.7'));
});

Deno.test('sync-error: over the per-IP limit → 429 and nothing stored', async () => {
  const f = fresh({ rateCount: RATE_LIMIT });
  const r = await post(f, JSON.stringify(GOOD));
  assertEquals(r.status, 429);
  assertEquals(r.json.error, 'rate_limited');
  assertEquals(stored(f).length, 0);
});

Deno.test('sync-error: body over the cap → 413 before anything is touched', async () => {
  const f = fresh();
  const big = JSON.stringify({ ...GOOD, error_message: 'x'.repeat(MAX_BODY_BYTES) });
  const r = await post(f, big);
  assertEquals(r.status, 413);
  assertEquals(f.rateInserts.length + stored(f).length, 0);
  // Chunked, no content-length: reading stops at the cap.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) { pulled++; c.enqueue(new Uint8Array(4096)); },
  });
  const chunked = await post(fresh(), endless);
  assertEquals(chunked.status, 413);
  assert(pulled < 10, `read ${pulled} chunks`);
});

Deno.test('sync-error: a connection that drops mid-body → 400, not a thrown 500', async () => {
  const f = fresh();
  let sent = false;
  const dropped = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent) { c.error(new TypeError('error reading a body from connection')); return; }
      sent = true;
      c.enqueue(new TextEncoder().encode('{"error_mess'));
    },
  });
  const r = await post(f, dropped);
  assertEquals(r.status, 400);
  assertEquals(r.json, { error: 'body_unreadable' });
  assertEquals(f.rateInserts.length + stored(f).length, 0);
});

Deno.test('sync-error: invalid JSON and schema violations → 400 without echo', async () => {
  const cases: Array<[unknown, string]> = [
    [[], 'invalid_body'],
    [{ ...GOOD, extra: 'x' }, 'unknown_field'],
    [{ ...GOOD, error_message: '' }, 'invalid_error_message'],
    [{ ...GOOD, error_message: 'x'.repeat(501) }, 'invalid_error_message'],
    [{ ...GOOD, user_id: 'not-a-uuid' }, 'invalid_user_id'],
    [{ ...GOOD, blob_count: -1 }, 'invalid_blob_count'],
    [{ ...GOOD, blob_count: 1.5 }, 'invalid_blob_count'],
    [{ ...GOOD, sync_attempts: 0 }, 'invalid_sync_attempts'],
    [{ ...GOOD, app_version: '<script>' }, 'invalid_app_version'],
  ];
  for (const [body, code] of cases) {
    const f = fresh();
    const r = await post(f, JSON.stringify(body));
    assertEquals(r.status, 400, code);
    assertEquals(r.json, { error: code });
    assertEquals(stored(f).length, 0);
  }
  const bad = await post(fresh(), '{not json');
  assertEquals(bad.json, { error: 'invalid_json' });
});

Deno.test('parseSyncErrorBody accepts the client payload, with nulls and defaults', () => {
  assertEquals(parseSyncErrorBody({ user_id: null, error_message: 'e' }), {
    ok: true,
    body: { user_id: null, error_message: 'e', blob_count: 0, sync_attempts: 1, app_version: null },
  });
});

Deno.test('sync-error: a verified user with no public.users row (FK) is stored as NULL, not a 500', async () => {
  const f = fresh({ fkUnknownUser: true });
  const r = await post(f, JSON.stringify(GOOD), { authorization: `Bearer ${JWT}` });
  assertEquals(r.status, 200);
  assertEquals(f.upserts.map((u) => u.user_id), [USER, null]);
  assertEquals(f.upsertMeta.map((m) => m.onConflict), ['user_id,error_hash,failure_day', 'user_id,error_hash,failure_day']);
});

Deno.test('sync-error: CORS answers rastrum.org and dev ports only', async () => {
  const pre = async (origin: string) => {
    const res = await handler(new Request('http://localhost/', { method: 'OPTIONS', headers: { origin } }));
    return res.headers.get('access-control-allow-origin');
  };
  assertEquals(await pre('https://rastrum.org'), 'https://rastrum.org');
  assertEquals(await pre('http://localhost:4321'), 'http://localhost:4321');
  assertEquals(await pre('https://evil.example'), 'https://rastrum.org');
});

Deno.test('sync-error: GET → 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 405);
  await res.body?.cancel();
});

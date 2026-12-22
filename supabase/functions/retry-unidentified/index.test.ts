/**
 * Contract smoke tests for retry-unidentified Edge Function.
 *
 * Auth model: cron-only — deployed --no-verify-jwt (in CRON_ONLY), so the
 * gateway does NOT gate it. The handler self-gates on X-Cron-Secret via
 * requireCronSecret. We assert the method + auth + env contract.
 *
 * Happy-path (real Supabase scan + identify EF fan-out) is skipped.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

const CRON = 'test-cron-secret';
const authedPost = () =>
  new Request('http://localhost/', {
    method: 'POST',
    headers: { 'x-cron-secret': CRON },
  });

Deno.test('retry-unidentified: rejects GET with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('retry-unidentified: rejects DELETE with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'DELETE' }));
  assertEquals(res.status, 405);
});

Deno.test('retry-unidentified: rejects OPTIONS with 405 (no CORS preflight)', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 405);
});

Deno.test('retry-unidentified: POST without X-Cron-Secret → 403', async () => {
  Deno.env.set('CRON_SECRET', CRON);
  const res = await handler(new Request('http://localhost/', { method: 'POST' }));
  assertEquals(res.status, 403);
});

Deno.test('retry-unidentified: authed POST with missing env → 500', async () => {
  Deno.env.set('CRON_SECRET', CRON);
  Deno.env.delete('SUPABASE_URL');
  Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
  const res = await handler(authedPost());
  assertEquals(res.status, 500);
});

// Happy-path scan + identify fan-out requires a real Supabase project with
// unidentified observations. TODO: integration test.
Deno.test.ignore('retry-unidentified: happy path queues identify calls', () => {});

// ── picking and marking: no batch made only of rows it cannot use ──

type RWorld = {
  obs: Array<{ id: string; observer_id: string | null; observed_at: string; evidence_type?: string | null }>;
  activeOwners?: string[];
  failMark?: boolean;
  failOwnerRead?: boolean;
  old?: string[];
  /** What identify answers (default: no result, {}). */
  identify?: { status: number; body: unknown };
};

async function runRetry(w: RWorld) {
  const env = { CRON_SECRET: CRON, SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const log: string[] = [];
  let query: URLSearchParams | null = null;
  let abandonQuery: URLSearchParams | null = null;
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.pathname === '/functions/v1/identify') {
      log.push(`identify:${(await req.json()).observation_id}`);
      return reply(w.identify?.body ?? {}, w.identify?.status ?? 200);
    }
    if (u.pathname === '/rest/v1/observations' && req.method === 'GET') {
      query = u.searchParams;
      return reply(w.obs);
    }
    if (u.pathname === '/rest/v1/observations' && req.method === 'PATCH') {
      const body = await req.json();
      if ('identify_retried_at' in body) {
        log.push(`mark:${u.searchParams.get('id')}`);
        return w.failMark ? reply({ message: 'down' }, 500) : new Response(null, { status: 204 });
      }
      abandonQuery = u.searchParams;
      log.push('abandon');
      return reply((w.old ?? []).map((id) => ({ id })));
    }
    if (u.pathname === '/rest/v1/users') {
      if (w.failOwnerRead) return reply({ message: 'down' }, 500);
      const id = (u.searchParams.get('id') ?? '').replace('eq.', '');
      const active = (w.activeOwners ?? []).includes(id);
      return reply({ last_active_at: active ? new Date().toISOString() : '2020-01-01T00:00:00Z' });
    }
    if (u.pathname === '/rest/v1/media_files') return reply({ url: 'https://media.rastrum.org/x.jpg', media_type: 'photo' });
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const res = await handler(authedPost());
    await new Promise((r) => setTimeout(r, 0));
    return { status: res.status, body: await res.json(), log, query: query as URLSearchParams | null, abandonQuery: abandonQuery as URLSearchParams | null };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const recent = () => new Date(Date.now() - 2 * 86_400_000).toISOString();

Deno.test('retry-unidentified: takes never-tried and longest-ago rows first, none tried in the last day', async () => {
  const r = await runRetry({ obs: [] });
  const q = r.query!;
  assertEquals(q.get('order'), 'identify_retried_at.asc.nullsfirst,observed_at.desc');
  const or = q.get('or') ?? '';
  assertEquals(or.startsWith('(identify_retried_at.is.null,identify_retried_at.lt.'), true);
  const since = Date.now() - Date.parse(or.slice('(identify_retried_at.is.null,identify_retried_at.lt.'.length, -1));
  assertEquals(Math.abs(since - 24 * 3_600_000) < 60_000, true);
});

Deno.test('retry-unidentified: marks the whole batch before sending anything', async () => {
  const r = await runRetry({
    obs: [
      { id: 'o1', observer_id: 'dormant', observed_at: recent() },
      { id: 'o2', observer_id: 'active', observed_at: recent() },
    ],
    activeOwners: ['active'],
  });
  assertEquals(r.status, 200);
  assertEquals(r.log.filter((l) => l.startsWith('mark:')), ['mark:in.(o1,o2)']);
  assertEquals(r.log.indexOf('mark:in.(o1,o2)') < r.log.findIndex((l) => l.startsWith('identify:')), true);
  assertEquals(r.log.includes('identify:o1'), true);
  assertEquals(r.log.includes('identify:o2'), false);
  assertEquals(r.body.skipped_active, 1);
});

Deno.test('retry-unidentified: a batch that cannot be marked sends nothing and answers 500', async () => {
  const r = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], failMark: true });
  assertEquals(r.status, 500);
  assertEquals(r.body.error, 'mark_failed');
  assertEquals(r.log.filter((l) => l.startsWith('identify:')), []);
});

Deno.test('retry-unidentified: a failed owner read is counted and answers 500', async () => {
  const r = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], failOwnerRead: true });
  assertEquals(r.status, 500);
  assertEquals(r.body.failed, 1);
  assertEquals(r.log.filter((l) => l.startsWith('identify:')), []);
});

Deno.test('retry-unidentified: abandons every row past 30 days in one update, whatever the batch holds', async () => {
  const r = await runRetry({ obs: [], old: ['x1', 'x2'] });
  assertEquals(r.status, 200);
  assertEquals(r.body.abandoned, 2);
  const a = r.abandonQuery!;
  assertEquals(a.get('id'), null);
  const cut = Date.now() - Date.parse((a.get('observed_at') ?? '').replace('lt.', ''));
  assertEquals(Math.abs(cut - 30 * 86_400_000) < 60_000, true);
  // The batch itself only holds rows younger than that.
  assertEquals((r.query!.getAll('observed_at')).some((v) => v.startsWith('gte.')), true);
});

for (const [label, identify, status, field] of [
  ['identify saved it', { status: 200, body: { persisted: true } }, 200, 'identified'],
  ['identify answered without saving it', { status: 200, body: { persisted: false, persist_skipped_reason: 'write_failed' } }, 500, 'not_saved'],
  ['identify failed', { status: 502, body: { error: 'upstream' } }, 500, 'identify_failed'],
  ['identify recognised nothing', { status: 200, body: { error: 'identification_failed' } }, 200, null],
  ['no engine could be used', { status: 200, body: { error: 'no_id_engine_available' } }, 500, 'identify_failed'],
  ['the photo cannot be read', { status: 422, body: { error: 'image_unreadable' } }, 200, null],
  ['the observation was deleted meanwhile', { status: 200, body: { persisted: false, persist_skipped_reason: 'observation_not_found' } }, 200, null],
] as const) {
  Deno.test(`retry-unidentified: when ${label}, the run says so (${status})`, async () => {
    const r = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], identify });
    assertEquals(r.status, status);
    assertEquals(r.body.queued, 1);
    for (const f of ['identified', 'not_saved', 'identify_failed']) assertEquals(r.body[f], f === field ? 1 : 0, f);
  });
}

Deno.test('retry-unidentified: classifyIdentifyAnswer', async () => {
  const { classifyIdentifyAnswer } = await import('./index.ts');
  assertEquals(classifyIdentifyAnswer(200, { persisted: true }), 'identified');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'write_failed' }), 'not_saved');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'owner_lookup_failed' }), 'not_saved');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'observation_not_found' }), 'gone');
  assertEquals(classifyIdentifyAnswer(200, { error: 'plantnet_no_result' }), 'no_result');
  assertEquals(classifyIdentifyAnswer(200, { error: 'no_id_engine_available' }), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(200, null), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(422, { error: 'image_unreadable' }), 'unusable');
  assertEquals(classifyIdentifyAnswer(503, {}), 'identify_failed');
});

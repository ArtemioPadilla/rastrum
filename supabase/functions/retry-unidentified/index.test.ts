/**
 * Contract smoke tests for retry-unidentified Edge Function.
 *
 * Auth model: cron-only — deployed --no-verify-jwt (in CRON_ONLY), so the
 * gateway does NOT gate it. The handler self-gates on X-Cron-Secret via
 * requireCronSecret. We assert the method + auth + env contract.
 *
 * Happy-path (real Supabase scan + identify EF fan-out) is skipped.
 */
import { setErrorSinkClientForTests } from '../_shared/error-reporter.ts';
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
  identify?: IdentifyStub;
  /** Per observation, over `identify`. */
  identifyFor?: Record<string, IdentifyStub>;
};
type IdentifyStub = { status: number; body: unknown } | { throws: unknown } | { bodyThrows: unknown };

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
      const id = (await req.json()).observation_id;
      log.push(`identify:${id}`);
      const stub = w.identifyFor?.[id] ?? w.identify ?? { status: 200, body: {} };
      if ('throws' in stub) throw stub.throws;
      if ('bodyThrows' in stub) {
        const why = stub.bodyThrows;
        return new Response(new ReadableStream({ start(c) { c.error(why); } }), { status: 200 });
      }
      return reply(stub.body, stub.status);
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
  const errors: Array<Record<string, unknown>> = [];
  setErrorSinkClientForTests({
    from: () => ({ insert: (row) => { errors.push(row); return Promise.resolve({ error: null }); } }),
  });
  try {
    const res = await handler(authedPost());
    await new Promise((r) => setTimeout(r, 0));
    return { status: res.status, body: await res.json(), log, errors, query: query as URLSearchParams | null, abandonQuery: abandonQuery as URLSearchParams | null };
  } finally {
    setErrorSinkClientForTests(undefined);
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
  ['no engine could be used', { status: 200, body: { error: 'no_id_engine_available' } }, 200, 'no_engine'],
  ['the only photo sent cannot be read', { status: 422, body: { error: 'image_unreadable' } }, 200, 'unusable'],
  ['the only request sent was rejected as invalid', { status: 400, body: { error: 'invalid_observation_id' } }, 200, 'unusable'],
  ['the only provider has no key', { status: 200, body: { error: 'plantnet_no_result', cascade_attempts: [{ provider: 'plantnet', confidence: null, error: 'no key' }] } }, 200, 'no_engine'],
  ['the gateway refused the call', { status: 401, body: { msg: 'invalid jwt' } }, 500, 'identify_failed'],
  ['identify is rate limited', { status: 429, body: { error: 'rate_limited' } }, 500, 'identify_failed'],
  ['a provider errored', { status: 200, body: { error: 'identification_failed', cascade_attempts: [{ provider: 'plantnet', confidence: null, error: 'HTTP 429' }] } }, 500, 'identify_failed'],
  ['every provider ran and found nothing', { status: 200, body: { error: 'identification_failed', cascade_attempts: [{ provider: 'claude_haiku', confidence: null }] } }, 200, null],
  ['the only call ran out of time', { throws: new DOMException('timed out', 'TimeoutError') }, 200, 'timed_out'],
  ['the only call ran out of time while answering', { bodyThrows: new DOMException('timed out', 'TimeoutError') }, 200, 'timed_out'],
  ['the answer from identify broke off', { bodyThrows: new TypeError('connection reset') }, 500, 'identify_failed'],
  ['the call to identify failed', { throws: new TypeError('connection reset') }, 500, 'identify_failed'],
  ['the observation was deleted meanwhile', { status: 200, body: { persisted: false, persist_skipped_reason: 'observation_not_found' } }, 200, null],
] as const) {
  Deno.test(`retry-unidentified: when ${label}, the run says so (${status})`, async () => {
    const r = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], identify });
    assertEquals(r.status, status);
    assertEquals(r.body.queued, 1);
    for (const f of ['identified', 'not_saved', 'identify_failed', 'timed_out', 'no_engine', 'unusable']) assertEquals(r.body[f], f === field ? 1 : 0, f);
  });
}

Deno.test('retry-unidentified: classifyIdentifyAnswer', async () => {
  const { classifyIdentifyAnswer } = await import('./index.ts');
  assertEquals(classifyIdentifyAnswer(200, { persisted: true }), 'identified');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'write_failed' }), 'not_saved');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'owner_lookup_failed' }), 'not_saved');
  assertEquals(classifyIdentifyAnswer(200, { persisted: false, persist_skipped_reason: 'observation_not_found' }), 'gone');
  assertEquals(classifyIdentifyAnswer(200, { error: 'plantnet_no_result' }), 'no_result');
  assertEquals(classifyIdentifyAnswer(200, { error: 'no_id_engine_available' }), 'no_engine');
  assertEquals(classifyIdentifyAnswer(200, null), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(422, { error: 'image_unreadable' }), 'unusable');
  assertEquals(classifyIdentifyAnswer(400, {}), 'unusable');
  assertEquals(classifyIdentifyAnswer(403, {}), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(404, {}), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(503, {}), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(200, { error: 'identification_failed', cascade_attempts: [{ error: 'x' }] }), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(200, { error: 'identification_failed', cascade_attempts: [{ confidence: 0.1 }] }), 'no_result');
  assertEquals(classifyIdentifyAnswer(200, { error: 'plantnet_no_result', cascade_attempts: [{ error: 'no key' }] }), 'no_engine');
  assertEquals(classifyIdentifyAnswer(200, { error: 'no_id_engine_available', cascade_attempts: [{ error: 'HTTP 429' }] }), 'identify_failed');
  assertEquals(classifyIdentifyAnswer(200, { error: 'identification_failed', cascade_attempts: [{ error: 'no key' }, { error: 'HTTP 529' }] }), 'identify_failed');
});

Deno.test('retry-unidentified: classifyIdentifyError', async () => {
  const { classifyIdentifyError } = await import('./index.ts');
  assertEquals(classifyIdentifyError(new DOMException('t', 'TimeoutError')), 'timed_out');
  assertEquals(classifyIdentifyError(new DOMException('a', 'AbortError')), 'identify_failed');
  assertEquals(classifyIdentifyError(new TypeError('reset')), 'identify_failed');
  assertEquals(classifyIdentifyError('x'), 'identify_failed');
});

const three = () => ['o1', 'o2', 'o3'].map((id) => ({ id, observer_id: 'dormant', observed_at: recent() }));
Deno.test('retry-unidentified: when every call of the batch timed out, the run fails (500, error row)', async () => {
  const r = await runRetry({ obs: three(), identify: { throws: new DOMException('timed out', 'TimeoutError') } });
  assertEquals(r.status, 500);
  assertEquals(r.body.timed_out, 3);
  assertEquals((r.errors[0].context as Record<string, unknown>).severity, 'error');
});

Deno.test('retry-unidentified: every photo of the batch unreadable is a warning (a blob can be gone)', async () => {
  const r = await runRetry({ obs: three(), identify: { status: 422, body: { error: 'image_unreadable' } } });
  assertEquals(r.status, 200);
  assertEquals(r.body.unusable, 3);
  assertEquals((r.errors[0].context as Record<string, unknown>).severity, 'warn');
});

Deno.test('retry-unidentified: no engine configured is a warning row, the run stays 200', async () => {
  const r = await runRetry({ obs: three(), identify: { status: 200, body: { error: 'no_id_engine_available' } } });
  assertEquals(r.status, 200);
  assertEquals(r.body.no_engine, 3);
  assertEquals(r.errors.length, 1);
  assertEquals((r.errors[0].context as Record<string, unknown>).severity, 'warn');
  assertEquals((r.errors[0].context as Record<string, unknown>).no_engine, 3);
});

Deno.test('retry-unidentified: some unreadable photos are a warning, the run stays 200', async () => {
  const r = await runRetry({
    obs: [
      { id: 'o1', observer_id: 'dormant', observed_at: recent() },
      { id: 'o2', observer_id: 'dormant', observed_at: recent() },
    ],
    identifyFor: {
      o1: { status: 422, body: { error: 'image_unreadable' } },
      o2: { status: 200, body: { persisted: true } },
    },
  });
  assertEquals(r.status, 200);
  assertEquals([r.body.unusable, r.body.identified], [1, 1]);
  assertEquals(r.errors.length, 1);
  assertEquals((r.errors[0].context as Record<string, unknown>).severity, 'warn');
});

Deno.test('retry-unidentified: callTimeoutMs shares one deadline, with a floor', async () => {
  const { callTimeoutMs } = await import('./index.ts');
  assertEquals(callTimeoutMs(100_000, 0), 100_000);
  assertEquals(callTimeoutMs(100_000, 40_000), 60_000);
  assertEquals(callTimeoutMs(100_000, 99_000), 5_000);
  assertEquals(callTimeoutMs(100_000, 120_000), 5_000);
});

Deno.test('retry-unidentified: some calls timing out is a warning, the run stays 200', async () => {
  const r = await runRetry({
    obs: [
      { id: 'o1', observer_id: 'dormant', observed_at: recent() },
      { id: 'o2', observer_id: 'dormant', observed_at: recent() },
    ],
    identifyFor: {
      o1: { throws: new DOMException('timed out', 'TimeoutError') },
      o2: { status: 200, body: { persisted: true } },
    },
  });
  assertEquals(r.status, 200);
  assertEquals([r.body.timed_out, r.body.identified], [1, 1]);
  assertEquals(r.errors.length, 1);
  assertEquals(r.errors[0].code, 'identify_not_saved');
  assertEquals((r.errors[0].context as Record<string, unknown>).severity, 'warn');
});

Deno.test('retry-unidentified: a failed call records an error row; a clean run records none', async () => {
  const bad = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], identify: { status: 502, body: {} } });
  assertEquals(bad.errors.length, 1);
  assertEquals((bad.errors[0].context as Record<string, unknown>).severity, 'error');
  const ok = await runRetry({ obs: [{ id: 'o1', observer_id: 'dormant', observed_at: recent() }], identify: { status: 200, body: { persisted: true } } });
  assertEquals(ok.errors.length, 0);
});

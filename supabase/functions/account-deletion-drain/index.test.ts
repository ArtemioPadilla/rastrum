/**
 * account-deletion-drain: cron-only, answers 500 with a function_errors row
 * while anything is still failing or R2 is not configured, 200 when the queue
 * drains. R2 and auth are stood in for; PostgREST is a fetch stub.
 */
import { assertEquals } from '@std/assert';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

Deno.env.set('SUPABASE_URL', 'http://pg.test');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
Deno.env.set('CRON_SECRET', 'cron');
const { handler, setDrainOpsForTests } = await import('./index.ts');

const U = '11111111-1111-4111-8111-111111111111';
const B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const loose = { sanitizeOps: false, sanitizeResources: false };

async function run(opts: { secret?: string; r2?: boolean; failKeys?: boolean }) {
  const rows = [
    { id: 1, batch: B, kind: 'r2_object', value: `avatars/${U}/a.jpg`, attempts: 0 },
    { id: 2, batch: B, kind: 'auth_user', value: U, attempts: 0 },
  ];
  const errors: Array<Record<string, unknown>> = [];
  const gone: number[] = [];
  const sink: ErrorSinkClient = { from: () => ({ insert: (row) => { errors.push(row); return Promise.resolve({ error: null }); } }) };
  setErrorSinkClientForTests(sink);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new globalThis.URL(req.url);
    if (u.pathname === '/rest/v1/account_deletion_queue' && req.method === 'GET') {
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/rest/v1/account_deletion_queue' && req.method === 'HEAD') {
      const left = rows.filter((r) => r.kind !== 'auth_user' && !gone.includes(r.id)).length;
      return new Response(null, { status: 200, headers: { 'content-range': `*/${left}` } });
    }
    if (u.pathname === '/rest/v1/account_deletion_queue' && req.method === 'DELETE') {
      gone.push(Number((u.searchParams.get('id') ?? '').replace('eq.', '')));
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/rest/v1/account_deletion_queue') return new Response(null, { status: 204 });
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  }) as typeof fetch;
  setDrainOpsForTests(() => opts.r2 === false ? null : {
    deleteKeys: () => opts.failKeys ? Promise.reject(new Error('x')) : Promise.resolve(),
    deleteStorageKeys: () => Promise.resolve(),
    deleteAuthUser: () => Promise.resolve(),
    forgetActor: () => Promise.resolve(),
    copyObject: () => Promise.resolve('copied' as const),
    pointMediaAt: () => Promise.resolve('moved' as const),
    stillReferenced: () => Promise.resolve(false),
    enqueue: () => Promise.resolve(),
  });
  try {
    const headers: Record<string, string> = {};
    if (opts.secret !== undefined) headers['x-cron-secret'] = opts.secret;
    const res = await handler(new Request('http://localhost/functions/v1/account-deletion-drain', { method: 'POST', headers }));
    return { status: res.status, body: await res.json().catch(() => null), errors };
  } finally {
    globalThis.fetch = real;
    setErrorSinkClientForTests(undefined);
  }
}

Deno.test({ name: 'account-deletion-drain: without the cron secret → 403', ...loose, fn: async () => {
  assertEquals((await run({})).status, 403);
  assertEquals((await run({ secret: 'wrong' })).status, 403);
} });

Deno.test({ name: 'account-deletion-drain: the queue drains → 200, no error row', ...loose, fn: async () => {
  const r = await run({ secret: 'cron' });
  assertEquals(r.status, 200);
  assertEquals(r.body, { done: 2, failed: 0, objects_deleted: 1 });
  assertEquals(r.errors.length, 0);
} });

Deno.test({ name: 'account-deletion-drain: something still failing → 500 and an error row', ...loose, fn: async () => {
  const r = await run({ secret: 'cron', failKeys: true });
  assertEquals(r.status, 500);
  assertEquals(r.errors.length, 1);
  assertEquals(r.errors[0].code, 'drain_incomplete');
} });

Deno.test({ name: 'account-deletion-drain: R2 not configured → 500 and an error row', ...loose, fn: async () => {
  const r = await run({ secret: 'cron', r2: false });
  assertEquals(r.status, 500);
  assertEquals(r.errors[0].code, 'r2_not_configured');
} });

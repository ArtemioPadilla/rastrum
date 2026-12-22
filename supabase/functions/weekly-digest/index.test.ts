import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

async function runWith(env: Record<string, string | undefined>, flagOn: boolean) {
  const all = { CRON_SECRET: 'cron-test', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc', ...env };
  const saved = Object.keys(all).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(all)) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  const original = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (path === '/rest/v1/app_feature_flags') {
      return new Response(JSON.stringify(flagOn ? { value: true } : { value: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`no query or send expected: ${path}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    return { status: res.status, body: await res.json(), paths };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

Deno.test('weekly-digest: off by the flag answers 200 whatever is configured (no hourly alert)', async () => {
  const r = await runWith({ UNSUBSCRIBE_SECRET: undefined, RESEND_API_KEY: undefined }, false);
  assertEquals(r.status, 200);
  assertEquals(r.body, { sent: 0, disabled: 'flag_off' });
  assertEquals(r.paths, ['/rest/v1/app_feature_flags']);
});

Deno.test('weekly-digest: on without UNSUBSCRIBE_SECRET sends nothing and answers 503', async () => {
  const r = await runWith({ UNSUBSCRIBE_SECRET: undefined, RESEND_API_KEY: 're-test' }, true);
  assertEquals(r.status, 503);
  assertEquals(r.body, { sent: 0, error: 'not_configured', missing: ['UNSUBSCRIBE_SECRET'] });
  assertEquals(r.paths, ['/rest/v1/app_feature_flags']);
});

Deno.test('weekly-digest: on without RESEND_API_KEY sends nothing and answers 503', async () => {
  const r = await runWith({ UNSUBSCRIBE_SECRET: 'u-test', RESEND_API_KEY: undefined }, true);
  assertEquals(r.status, 503);
  assertEquals(r.body.missing, ['RESEND_API_KEY']);
  assertEquals(r.paths, ['/rest/v1/app_feature_flags']);
});

Deno.test('weekly-digest: still refuses a caller without the cron secret', async () => {
  const saved = Deno.env.get('CRON_SECRET');
  Deno.env.set('CRON_SECRET', 'cron-test');
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST' }));
    assertEquals(res.status, 403);
  } finally {
    if (saved === undefined) Deno.env.delete('CRON_SECRET'); else Deno.env.set('CRON_SECRET', saved);
  }
});

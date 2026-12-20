import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler, isQuotaLow, warnPercent } from './index.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

const ENV = {
  CRON_SECRET: 'cron-test',
  SUPABASE_URL: 'http://supabase.test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  PLANTNET_API_KEY: 'plantnet-test-key',
  PLANTNET_QUOTA_WEBHOOK_URL: undefined,
  PLANTNET_QUOTA_WARN_PERCENT: undefined,
} as const;

async function run(
  usage: { status: number; body: unknown },
  opts: { upsertStatus?: number; env?: Record<string, string | undefined> } = {},
): Promise<{ status: number; rows: Array<Record<string, unknown>>; upserts: number }> {
  const before: Record<string, string | undefined> = {};
  const env = { ...ENV, ...(opts.env ?? {}) };
  for (const [k, v] of Object.entries(env)) {
    before[k] = Deno.env.get(k);
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  const rows: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = {
    from: () => ({ insert: (row) => { rows.push(row); return Promise.resolve({ error: null }); } }),
  };
  setErrorSinkClientForTests(sink);
  let upserts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://my-api.plantnet.org/v2/usage')) {
      return Promise.resolve(new Response(JSON.stringify(usage.body), { status: usage.status }));
    }
    if (url.startsWith('http://supabase.test/rest/v1/api_usage')) {
      upserts++;
      const st = opts.upsertStatus ?? 201;
      return Promise.resolve(new Response(st >= 400 ? '{"message":"denied"}' : '', { status: st, headers: { 'content-type': 'application/json' } }));
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    await res.body?.cancel();
    return { status: res.status, rows, upserts };
  } finally {
    globalThis.fetch = originalFetch;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

Deno.test('isQuotaLow: at/over the used-% threshold only', () => {
  assertEquals(isQuotaLow(500, 101, 80), false);
  assertEquals(isQuotaLow(500, 100, 80), true);
  assertEquals(isQuotaLow(500, 0, 80), true);
  assertEquals(isQuotaLow(0, 0, 80), false);
});

Deno.test('warnPercent: default 80, valid override, garbage ignored', () => {
  const before = Deno.env.get('PLANTNET_QUOTA_WARN_PERCENT');
  try {
    Deno.env.delete('PLANTNET_QUOTA_WARN_PERCENT');
    assertEquals(warnPercent(), 80);
    Deno.env.set('PLANTNET_QUOTA_WARN_PERCENT', '95');
    assertEquals(warnPercent(), 95);
    Deno.env.set('PLANTNET_QUOTA_WARN_PERCENT', '400');
    assertEquals(warnPercent(), 80);
  } finally {
    if (before === undefined) Deno.env.delete('PLANTNET_QUOTA_WARN_PERCENT'); else Deno.env.set('PLANTNET_QUOTA_WARN_PERCENT', before);
  }
});

Deno.test('plantnet-monitor: low quota writes a warn row without any webhook', async () => {
  const r = await run({ status: 200, body: { quota: 500, remaining: 40 } });
  assertEquals(r.status, 200);
  assertEquals(r.upserts, 1);
  assertEquals(r.rows.length, 1);
  assertEquals(r.rows[0].function_name, 'plantnet-monitor');
  assertEquals(r.rows[0].code, 'plantnet_quota_low');
  assertEquals(r.rows[0].context, { used: 460, quota: 500, remaining: 40, threshold_percent: 80, severity: 'warn' });
  assertEquals(JSON.stringify(r.rows).includes('plantnet-test-key'), false);
});

Deno.test('plantnet-monitor: healthy quota writes nothing', async () => {
  const r = await run({ status: 200, body: { quota: 500, remaining: 450 } });
  assertEquals(r.rows.length, 0);
});

Deno.test('plantnet-monitor: failed usage probe is an error row', async () => {
  const r = await run({ status: 500, body: {} });
  assertEquals(r.status, 200);
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
  assertEquals((r.rows[0].context as Record<string, unknown>).severity, 'error');
});

Deno.test('plantnet-monitor: unexpected usage shape is reported, not read as 0/0', async () => {
  const r = await run({ status: 200, body: { something: 'else' } });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_unparsed']);
});

Deno.test('plantnet-monitor: failed api_usage write is an error row', async () => {
  const r = await run({ status: 200, body: { quota: 500, remaining: 450 } }, { upsertStatus: 403 });
  assertEquals(r.rows.map((x) => x.code), ['api_usage_upsert_failed']);
});

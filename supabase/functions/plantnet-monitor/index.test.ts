import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler, isQuotaLow, parseQuota, warnPercent } from './index.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

const ENV = {
  CRON_SECRET: 'cron-test',
  SUPABASE_URL: 'http://supabase.test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  PLANTNET_API_KEY: 'plantnet-test-key',
  PLANTNET_QUOTA_WEBHOOK_URL: undefined,
  PLANTNET_QUOTA_WARN_PERCENT: undefined,
} as const;

type Reply = { status: number; body: unknown } | 'network-error';

const DOC_DAILY = {
  day: '2025-02-04',
  quota: {
    identify: { count: 3362, total: 5000, remaining: 1638 },
    dwc: { count: 0, total: 200, remaining: 200 },
  },
};
const daily = (count: number, total: number, remaining: number) => ({
  day: new Date().toISOString().slice(0, 10),
  quota: { identify: { count, total, remaining } },
});

async function run(
  replies: { daily: Reply; quota?: Reply },
  opts: { upsertStatus?: number; env?: Record<string, string | undefined> } = {},
): Promise<{ status: number; body: string; rows: Array<Record<string, unknown>>; upserts: Array<Record<string, unknown>>; paths: string[]; logs: string; hooks: string[] }> {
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
  const upserts: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  const hooks: string[] = [];
  const logged: unknown[] = [];
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a: unknown[]) => { logged.push(a); };
  const originalFetch = globalThis.fetch;
  const reply = (r: Reply | undefined, url: string) => {
    if (r === undefined) return Promise.reject(new Error(`unexpected fetch ${url}`));
    // Deno's real fetch errors name the URL, key included.
    if (r === 'network-error') return Promise.reject(new TypeError(`error sending request for url (${url})`));
    return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status }));
  };
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const u = new URL(url);
    if (u.hostname === 'my-api.plantnet.org') {
      paths.push(u.pathname);
      if (u.pathname === '/v2/quota/daily') return reply(replies.daily, url);
      if (u.pathname === '/v2/quota') return reply(replies.quota, url);
      return reply(undefined, url);
    }
    if (u.hostname === 'hooks.test') {
      hooks.push(String(init?.body ?? ''));
      return new Response('ok');
    }
    if (u.hostname === 'supabase.test' && u.pathname === '/rest/v1/api_usage') {
      const sent = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
      upserts.push(JSON.parse(sent));
      const st = opts.upsertStatus ?? 201;
      return new Response(st >= 400 ? '{"message":"denied"}' : '', { status: st, headers: { 'content-type': 'application/json' } });
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    const body = await res.text();
    return { status: res.status, body, rows, upserts, paths, logs: JSON.stringify(logged), hooks };
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(console, originalConsole);
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

const KEY = ENV.PLANTNET_API_KEY;
function assertNoKey(r: { body: string; rows: unknown[]; logs: string }) {
  for (const s of [r.body, JSON.stringify(r.rows), r.logs]) {
    assertEquals(s.includes(KEY), false);
    assertEquals(s.includes('my-api.plantnet.org'), false);
  }
}

Deno.test('parseQuota: the documented /v2/quota/daily example', () => {
  assertEquals(parseQuota(DOC_DAILY), { ok: true, used: 3362, quota: 5000, remaining: 1638 });
});

Deno.test('parseQuota: extra fields and other request types are ignored', () => {
  const body = { ...DOC_DAILY, extra: [1, 2], quota: { ...DOC_DAILY.quota, identify: { ...DOC_DAILY.quota.identify, note: 'x' }, other: 7 } };
  assertEquals(parseQuota(body), { ok: true, used: 3362, quota: 5000, remaining: 1638 });
});

Deno.test('parseQuota: missing or non-numeric fields are unparsed, never 0', () => {
  const id = DOC_DAILY.quota.identify;
  const with_ = (identify: unknown) => ({ day: 'd', quota: { identify } });
  assertEquals(parseQuota(null), { ok: false, reason: 'not_an_object' });
  assertEquals(parseQuota([]), { ok: false, reason: 'not_an_object' });
  assertEquals(parseQuota({ quota: { dwc: id } }), { ok: false, reason: 'no_identify_entry' });
  assertEquals(parseQuota(with_({ total: 5000, remaining: 10 })), { ok: false, reason: 'bad_count' });
  assertEquals(parseQuota(with_({ ...id, count: '3362' })), { ok: false, reason: 'bad_count' });
  assertEquals(parseQuota(with_({ ...id, count: -1 })), { ok: false, reason: 'bad_count' });
  assertEquals(parseQuota(with_({ ...id, total: null })), { ok: false, reason: 'bad_total' });
  assertEquals(parseQuota(with_({ ...id, total: 0, remaining: 0, count: 0 })), { ok: false, reason: 'bad_total' });
  assertEquals(parseQuota(with_({ ...id, remaining: 'lots' })), { ok: false, reason: 'bad_remaining' });
  assertEquals(parseQuota(with_({ ...id, remaining: 9000 })), { ok: false, reason: 'inconsistent' });
});

Deno.test('parseQuota: a different nesting is unparsed, not guessed', () => {
  assertEquals(parseQuota({ identify: DOC_DAILY.quota.identify }), { ok: false, reason: 'no_identify_entry' });
  assertEquals(parseQuota({ quota: 5000, remaining: 1638 }), { ok: false, reason: 'no_identify_entry' });
  assertEquals(parseQuota({ data: DOC_DAILY }), { ok: false, reason: 'no_identify_entry' });
});

Deno.test('parseQuota: no total in the daily answer takes the limit from /v2/quota', () => {
  const noTotal = { day: 'd', quota: { identify: { count: 100 } } };
  assertEquals(parseQuota(noTotal), { ok: false, reason: 'no_total' });
  assertEquals(parseQuota(noTotal, { quota: { identify: 500, dwc: 200 } }), { ok: true, used: 100, quota: 500, remaining: 400 });
  assertEquals(parseQuota(noTotal, { quota: { identify: '500' } }), { ok: false, reason: 'bad_total' });
  assertEquals(parseQuota(noTotal, { quota: { dwc: 200 } }), { ok: false, reason: 'no_total' });
});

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
  const r = await run({ daily: { status: 200, body: daily(460, 500, 40) } });
  assertEquals(r.status, 200);
  assertEquals(r.paths, ['/v2/quota/daily']);
  assertEquals(r.upserts.length, 1);
  assertEquals(r.upserts[0].used, 460);
  assertEquals(r.upserts[0].quota, 500);
  assertEquals(r.upserts[0].remaining, 40);
  assertEquals(r.rows.length, 1);
  assertEquals(r.rows[0].function_name, 'plantnet-monitor');
  assertEquals(r.rows[0].code, 'plantnet_quota_low');
  assertEquals(r.rows[0].context, { used: 460, quota: 500, remaining: 40, threshold_percent: 80, severity: 'warn' });
  assertNoKey(r);
});

Deno.test('plantnet-monitor: the documented example is healthy and stored', async () => {
  const body = { ...DOC_DAILY, day: new Date().toISOString().slice(0, 10) };
  const r = await run({ daily: { status: 200, body } });
  assertEquals(r.rows.length, 0);
  assertEquals([r.upserts[0].used, r.upserts[0].quota, r.upserts[0].remaining], [3362, 5000, 1638]);
  assertEquals(r.upserts[0].raw, { daily: body });
});

Deno.test('parseQuota: a count for another day is not today\'s', () => {
  assertEquals(parseQuota(DOC_DAILY, undefined, '2025-02-04'), { ok: true, used: 3362, quota: 5000, remaining: 1638 });
  assertEquals(parseQuota(DOC_DAILY, undefined, '2025-02-05'), { ok: false, reason: 'wrong_day' });
  const { day: _day, ...noDay } = DOC_DAILY;
  assertEquals(parseQuota(noDay, undefined, '2025-02-05').ok, true);
});

Deno.test('plantnet-monitor: a body for another day stores nothing and says so', async () => {
  const r = await run({ daily: { status: 200, body: DOC_DAILY } });
  assertEquals(r.upserts.length, 0);
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_unparsed']);
  assertEquals(r.rows[0].context, { reason: 'wrong_day', severity: 'error' });
});

Deno.test('plantnet-monitor: the webhook and the warn row use the same used-%', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const env = { PLANTNET_QUOTA_WEBHOOK_URL: 'https://hooks.test/x' };
  // count says 90 % used, remaining says 60 %: neither alert may fire.
  const split = await run({ daily: { status: 200, body: { day: today, quota: { identify: { count: 4500, total: 5000, remaining: 2000 } } } } }, { env });
  assertEquals([split.rows.length, split.hooks.length], [0, 0]);
  // Both fire together once remaining says 90 %.
  const low = await run({ daily: { status: 200, body: daily(4500, 5000, 500) } }, { env });
  assertEquals(low.rows.map((x) => x.code), ['plantnet_quota_low']);
  assertEquals(low.hooks.length, 1);
  assertEquals(low.hooks[0].includes(KEY), false);
});

Deno.test('plantnet-monitor: no total in the daily answer reads /v2/quota', async () => {
  const r = await run({
    daily: { status: 200, body: { quota: { identify: { count: 450 } } } },
    quota: { status: 200, body: { quota: { identify: 500 } } },
  });
  assertEquals(r.paths, ['/v2/quota/daily', '/v2/quota']);
  assertEquals([r.upserts[0].used, r.upserts[0].quota, r.upserts[0].remaining], [450, 500, 50]);
  assertEquals(r.rows.map((x) => x.code), ['plantnet_quota_low']);
});

Deno.test('plantnet-monitor: a non-2xx records only the status, never the URL or key', async () => {
  for (const status of [404, 401, 500]) {
    const r = await run({ daily: { status, body: { message: `bad key ${KEY}` } } });
    assertEquals(r.status, 200);
    assertEquals(r.upserts.length, 0);
    assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
    assertEquals(r.rows[0].context, { status, severity: 'error' });
    assertEquals(r.rows[0].error_message ?? null, null);
    assertNoKey(r);
  }
});

Deno.test('plantnet-monitor: a network error whose message names the URL leaks nothing', async () => {
  const r = await run({ daily: 'network-error' });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
  assertEquals(r.rows[0].context, { status: null, severity: 'error' });
  assertNoKey(r);
});

Deno.test('plantnet-monitor: a failed /v2/quota fallback is a failed probe', async () => {
  const r = await run({ daily: { status: 200, body: { quota: { identify: { count: 1 } } } }, quota: 'network-error' });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
  assertEquals(r.rows[0].context, { status: null, route: 'quota', severity: 'error' });
  assertNoKey(r);
});

Deno.test('plantnet-monitor: unexpected shape is an unparsed error, with no api_usage row and no false low', async () => {
  for (const body of [{ something: 'else' }, { quota: 0, remaining: 0 }, { quota: { identify: { count: 'x', total: 5000, remaining: 1 } } }]) {
    const r = await run({ daily: { status: 200, body } });
    assertEquals(r.upserts.length, 0);
    assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_unparsed']);
    assertEquals((r.rows[0].context as Record<string, unknown>).severity, 'error');
    assertEquals(typeof (r.rows[0].context as Record<string, unknown>).reason, 'string');
  }
});

Deno.test('plantnet-monitor: failed api_usage write is an error row', async () => {
  const r = await run({ daily: { status: 200, body: daily(50, 500, 450) } }, { upsertStatus: 403 });
  assertEquals(r.rows.map((x) => x.code), ['api_usage_upsert_failed']);
});

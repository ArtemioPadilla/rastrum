import { assertEquals } from '@std/assert';
import { describeQuotaShape, handler, isoDay, isQuotaLow, parseQuota, shouldAlert, warnPercent } from './index.ts';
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
  opts: {
    upsertStatus?: number;
    env?: Record<string, string | undefined>;
    /** function_errors rows already in the table; 'error' makes lookups fail. */
    existing?: Array<{ code: string; context: Record<string, unknown>; acknowledged?: boolean }> | 'error';
    /** The function_errors insert fails (nothing is recorded). */
    sinkFails?: boolean;
  } = {},
): Promise<{ status: number; body: string; rows: Array<Record<string, unknown>>; upserts: Array<Record<string, unknown>>; paths: string[]; logs: string; hooks: string[]; lookups: string[] }> {
  const before: Record<string, string | undefined> = {};
  const env = { ...ENV, ...(opts.env ?? {}) };
  for (const [k, v] of Object.entries(env)) {
    before[k] = Deno.env.get(k);
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  const rows: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = {
    from: () => ({ insert: (row) => {
      if (opts.sinkFails) return Promise.resolve({ error: { message: 'denied' } });
      rows.push(row);
      return Promise.resolve({ error: null });
    } }),
  };
  setErrorSinkClientForTests(sink);
  const upserts: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  const hooks: string[] = [];
  const lookups: string[] = [];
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
    if (u.hostname === 'supabase.test' && u.pathname === '/rest/v1/function_errors') {
      lookups.push(u.search);
      if (opts.existing === 'error') return new Response('{"message":"denied"}', { status: 500, headers: { 'content-type': 'application/json' } });
      const eq = (k: string) => u.searchParams.get(k)?.replace(/^eq\./, '');
      const code = eq('code');
      const filters = [...u.searchParams.keys()].filter((k) => k.startsWith('context->>'));
      const unackOnly = u.searchParams.get('acknowledged_at') === 'is.null';
      const rows = (opts.existing ?? []).filter((r) =>
        r.code === code && !(unackOnly && r.acknowledged) &&
        filters.every((k) => String(r.context[k.slice('context->>'.length)]) === eq(k)));
      return new Response(JSON.stringify(rows.map((r) => ({ context: r.context }))), { status: 200, headers: { 'content-type': 'application/json' } });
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
    return { status: res.status, body, rows, upserts, paths, logs: JSON.stringify(logged), hooks, lookups };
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
    assertEquals(s.includes('api-key='), false);
  }
}

Deno.test('parseQuota: the documented /v2/quota/daily example', () => {
  assertEquals(parseQuota(DOC_DAILY), { ok: true, day: '2025-02-04', used: 3362, quota: 5000, remaining: 1638 });
});

Deno.test('parseQuota: extra fields and other request types are ignored', () => {
  const body = { ...DOC_DAILY, extra: [1, 2], quota: { ...DOC_DAILY.quota, identify: { ...DOC_DAILY.quota.identify, note: 'x' }, other: 7 } };
  assertEquals(parseQuota(body), { ok: true, day: '2025-02-04', used: 3362, quota: 5000, remaining: 1638 });
});

Deno.test('parseQuota: missing or non-numeric fields are unparsed, never 0', () => {
  const id = DOC_DAILY.quota.identify;
  const with_ = (identify: unknown) => ({ quota: { identify } });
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
  const noTotal = { quota: { identify: { count: 100 } } };
  assertEquals(parseQuota(noTotal), { ok: false, reason: 'no_total' });
  assertEquals(parseQuota(noTotal, { quota: { identify: 500, dwc: 200 } }), { ok: true, day: null, used: 100, quota: 500, remaining: 400 });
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
  assertEquals(r.rows[0].context, { day: new Date().toISOString().slice(0, 10), used: 460, quota: 500, remaining: 40, threshold_percent: 80, severity: 'warn' });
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
  assertEquals(parseQuota(DOC_DAILY, undefined, '2025-02-04'), { ok: true, day: '2025-02-04', used: 3362, quota: 5000, remaining: 1638 });
  assertEquals(parseQuota(DOC_DAILY, undefined, '2025-02-07'), { ok: false, reason: 'wrong_day' });
  const { day: _day, ...noDay } = DOC_DAILY;
  assertEquals(parseQuota(noDay, undefined, '2025-02-07').ok, true);
});

Deno.test('plantnet-monitor: a body for another day stores nothing and says so', async () => {
  const r = await run({ daily: { status: 200, body: DOC_DAILY } });
  assertEquals(r.upserts.length, 0);
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_unparsed']);
  const ctx = r.rows[0].context as Record<string, unknown>;
  assertEquals([ctx.reason, ctx.severity], ['wrong_day', 'error']);
  const today = new Date().toISOString().slice(0, 10);
  const expectedOffset = Math.round((Date.parse('2025-02-04T00:00:00Z') - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  assertEquals((ctx.shape as Record<string, unknown>).day_offset_days, expectedOffset);
  assertEquals(ctx.limits_shape, undefined);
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
    assertEquals(r.rows[0].context, { status, route: 'daily', status_class: `http_${status}`, severity: 'error' });
    assertEquals(r.rows[0].error_message ?? null, null);
    assertNoKey(r);
  }
});

Deno.test('plantnet-monitor: a network error whose message names the URL leaks nothing', async () => {
  const r = await run({ daily: 'network-error' });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
  assertEquals(r.rows[0].context, { status: null, route: 'daily', status_class: 'no_response', severity: 'error' });
  assertNoKey(r);
});

Deno.test('plantnet-monitor: a failed /v2/quota fallback is a failed probe', async () => {
  const r = await run({ daily: { status: 200, body: { quota: { identify: { count: 1 } } } }, quota: 'network-error' });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_usage_failed']);
  assertEquals(r.rows[0].context, { status: null, route: 'quota', status_class: 'no_response', severity: 'error' });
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

Deno.test('describeQuotaShape: the documented answer, by key names and types only', () => {
  assertEquals(describeQuotaShape(DOC_DAILY, '2025-02-05'), {
    top_type: 'object',
    top_keys: { day: 'string', quota: 'object' },
    quota_type: 'object',
    quota_keys: { identify: 'object', dwc: 'object' },
    identify_type: 'object',
    identify_keys: { count: 'integer', total: 'integer', remaining: 'integer' },
    keys_dropped: 0,
    day_present: true,
    day_is_iso_date: true,
    day_offset_days: -1,
  });
});

Deno.test('describeQuotaShape: other nestings, types and days, never a value', () => {
  const body = {
    day: '2026-12-22T00:00:00Z',
    quota: { identify: [{ count: 31337 }], 'bad key!': 'SECRET_VALUE', ['k'.repeat(41)]: 1 },
    note: 'SECRET_NOTE',
    ratio: 0.5,
    nothing: null,
  };
  const shape = describeQuotaShape(body, '2026-12-22');
  assertEquals(shape.top_keys, { day: 'string', quota: 'object', note: 'string', ratio: 'number', nothing: 'null' });
  assertEquals(shape.quota_keys, { identify: 'array' });
  assertEquals(shape.identify_type, 'array');
  assertEquals(shape.identify_keys, undefined);
  assertEquals(shape.keys_dropped, 2);
  assertEquals([shape.day_present, shape.day_is_iso_date, shape.day_offset_days], [true, false, undefined]);
  const text = JSON.stringify(shape);
  for (const v of ['SECRET', '31337', '2026-12-22', '0.5']) assertEquals(text.includes(v), false, v);

  assertEquals(describeQuotaShape({ day: '2026-02-30' }, '2026-02-28').day_is_iso_date, false);
  assertEquals(describeQuotaShape({ day: '2026-12-23' }, '2026-12-22').day_offset_days, 1);
  assertEquals(describeQuotaShape({}, '2026-12-22').day_present, false);
  assertEquals(describeQuotaShape('text', '2026-12-22'), { top_type: 'string', keys_dropped: 0, day_present: false, day_is_iso_date: false });
  assertEquals(describeQuotaShape([1, 2], '2026-12-22').top_type, 'array');
});

Deno.test('describeQuotaShape: drops key names that look like data', () => {
  const shape = describeQuotaShape({
    quota: { identify: { '2026-12-22': 31, '12345': 1, abcdefghijklmnopqrstuvwxyz0123: 1, count: 2, total_v2: 3 } },
  }, '2026-12-22');
  assertEquals(shape.identify_keys, { count: 'integer', total_v2: 'integer' });
  assertEquals(shape.keys_dropped, 3);
  assertEquals(JSON.stringify(shape).includes('2026-12-22'), false);
});

Deno.test('describeQuotaShape: at most 20 keys per level, the rest counted', () => {
  const wide = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
  const shape = describeQuotaShape(wide, '2026-12-22');
  assertEquals(Object.keys(shape.top_keys ?? {}).length, 20);
  assertEquals(shape.keys_dropped, 10);
});

Deno.test('plantnet-monitor: an unparsed answer stores its shape next to the reason, and no value', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const r = await run({ daily: { status: 200, body: { day: today, quota: { identify: { count: 'SECRET_COUNT', total: 5000 } } } } });
  const ctx = r.rows[0].context as Record<string, unknown>;
  assertEquals(ctx.reason, 'bad_count');
  const shape = ctx.shape as Record<string, unknown>;
  assertEquals(shape.identify_keys, { count: 'string', total: 'integer' });
  assertEquals(shape.day_offset_days, 0);
  assertEquals(JSON.stringify(r.rows).includes('SECRET_COUNT'), false);
  assertEquals(JSON.stringify(r.rows).includes('5000'), false);
  assertNoKey(r);
});

Deno.test('plantnet-monitor: with the /v2/quota fallback, its shape is stored too', async () => {
  const r = await run({
    daily: { status: 200, body: { quota: { identify: { count: 1 } } } },
    quota: { status: 200, body: { quota: { identify: 'lots' } } },
  });
  const ctx = r.rows[0].context as Record<string, unknown>;
  assertEquals(ctx.reason, 'bad_total');
  assertEquals((ctx.limits_shape as Record<string, unknown>).quota_keys, { identify: 'string' });
});

// ── hourly runs: PlantNet's day, once-a-day alerts ──────────────────────

const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const withDay = (day: unknown) => ({ day, quota: { identify: { count: 100, total: 500, remaining: 400 } } });

Deno.test('isoDay: real YYYY-MM-DD dates only', () => {
  assertEquals(isoDay('2026-12-22'), '2026-12-22');
  assertEquals(isoDay('2024-02-29'), '2024-02-29');
  for (const bad of ['2026-02-30', '2025-02-29', '2026-13-01', '2026-12-22T00:00:00Z', '22/12/2026', '20261222', '', 20261222, null]) {
    assertEquals(isoDay(bad), null, String(bad));
  }
});

Deno.test('parseQuota: a day within one day of UTC is accepted and returned', () => {
  const today = '2026-12-22';
  for (const off of [-1, 0, 1]) {
    const r = parseQuota(withDay(shift(today, off)), undefined, today);
    assertEquals(r, { ok: true, day: shift(today, off), used: 100, quota: 500, remaining: 400 }, `offset ${off}`);
  }
  // across a month and a year boundary
  assertEquals(parseQuota(withDay('2027-01-01'), undefined, '2026-12-31'), { ok: true, day: '2027-01-01', used: 100, quota: 500, remaining: 400 });
});

Deno.test('parseQuota: further off, or not an ISO date, is wrong_day', () => {
  const today = '2026-12-22';
  for (const day of [shift(today, 2), shift(today, -2), '2026-02-30', '22/12/2026', '2026-12-22T00:00:00+01:00', 20261222, true, {}]) {
    assertEquals(parseQuota(withDay(day), undefined, today), { ok: false, reason: 'wrong_day' }, JSON.stringify(day));
  }
});

Deno.test('parseQuota: without a day, the count is today\'s', () => {
  const { day: _d, ...noDay } = withDay('x');
  assertEquals(parseQuota(noDay, undefined, '2026-12-22'), { ok: true, day: '2026-12-22', used: 100, quota: 500, remaining: 400 });
  assertEquals(parseQuota(withDay(null), undefined, '2026-12-22'), { ok: true, day: '2026-12-22', used: 100, quota: 500, remaining: 400 });
});

Deno.test('shouldAlert: first crossing alerts, staying over does not, a new day alerts again', () => {
  const low = { quota: 500, remaining: 50 };
  const ok = { quota: 500, remaining: 400 };
  assertEquals(shouldAlert(null, low, 80), true); // no alert for this day yet: first crossing, or a new day
  assertEquals(shouldAlert({ threshold_percent: 80 }, low, 80), false); // already alerted today
  assertEquals(shouldAlert({ threshold_percent: 80 }, { quota: 500, remaining: 10 }, 80), false);
  assertEquals(shouldAlert(null, ok, 80), false);
  assertEquals(shouldAlert({ threshold_percent: 80 }, ok, 80), false);
  assertEquals(shouldAlert({ threshold_percent: 90 }, low, 80), true); // threshold changed: alert anew
});

Deno.test('plantnet-monitor: stores the count under PlantNet\'s day, not the UTC date', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const ahead = shift(today, 1);
  const r = await run({ daily: { status: 200, body: withDay(ahead) } });
  assertEquals(r.rows, []);
  assertEquals(r.upserts.length, 1);
  assertEquals(r.upserts[0].date, ahead);
  assertEquals(JSON.parse(r.body).day, ahead);
});

Deno.test('plantnet-monitor: hourly runs alert once a day', async () => {
  const env = { PLANTNET_QUOTA_WEBHOOK_URL: 'https://hooks.test/x' };
  const today = new Date().toISOString().slice(0, 10);
  const lowBody = daily(460, 500, 40);
  const first = await run({ daily: { status: 200, body: lowBody } }, { env });
  assertEquals(first.rows.map((x) => x.code), ['plantnet_quota_low']);
  assertEquals((first.rows[0].context as Record<string, unknown>).day, today);
  assertEquals(first.hooks.length, 1);
  assertEquals(first.lookups.some((q) => q.includes('code=eq.plantnet_quota_low') && q.includes(`context-%3E%3Eday=eq.${today}`)), true);

  const alreadyToday = [{ code: 'plantnet_quota_low', context: { day: today, threshold_percent: 80, severity: 'warn' } }];
  const later = await run({ daily: { status: 200, body: lowBody } }, { env, existing: alreadyToday });
  assertEquals(later.rows, []);
  assertEquals(later.hooks, []);
  assertEquals(later.upserts.length, 1); // the row is still refreshed

  const yesterday = [{ code: 'plantnet_quota_low', context: { day: shift(today, -1), threshold_percent: 80, severity: 'warn' } }];
  const newDay = await run({ daily: { status: 200, body: lowBody } }, { env, existing: yesterday });
  assertEquals(newDay.rows.map((x) => x.code), ['plantnet_quota_low']);
  assertEquals(newDay.hooks.length, 1);
});

Deno.test('plantnet-monitor: a failed lookup alerts rather than staying silent', async () => {
  const r = await run({ daily: { status: 200, body: daily(460, 500, 40) } }, { existing: 'error' });
  assertEquals(r.rows.map((x) => x.code), ['plantnet_quota_low']);
  assertEquals(r.upserts.length, 1);
});

Deno.test('plantnet-monitor: no webhook unless the warn row (the once-a-day record) was written', async () => {
  const env = { PLANTNET_QUOTA_WEBHOOK_URL: 'https://hooks.test/x' };
  const r = await run({ daily: { status: 200, body: daily(460, 500, 40) } }, { env, sinkFails: true });
  assertEquals(r.hooks, []);
  assertEquals(JSON.parse(r.body).alerted, false);
});

Deno.test('plantnet-monitor: failure rows are written once per UTC day, per reason', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const failedToday = [{ code: 'plantnet_usage_failed', context: { status: 503, route: 'daily', status_class: 'http_503', severity: 'error' } }];
  assertEquals((await run({ daily: { status: 503, body: {} } }, { existing: failedToday })).rows, []);
  assertEquals((await run({ daily: { status: 503, body: {} } })).rows.map((x) => x.code), ['plantnet_usage_failed']);
  // a different failure the same day is written (e.g. a revoked key)
  assertEquals((await run({ daily: { status: 401, body: {} } }, { existing: failedToday })).rows.map((x) => (x.context as Record<string, unknown>).status), [401]);
  // a network failure dedupes too (status is null, status_class is not)
  const noResponse = [{ code: 'plantnet_usage_failed', context: { status: null, route: 'daily', status_class: 'no_response' } }];
  assertEquals((await run({ daily: 'network-error' }, { existing: noResponse })).rows, []);
  // an acknowledged row does not silence the rest of the day
  const acked = [{ ...failedToday[0], acknowledged: true }];
  assertEquals((await run({ daily: { status: 503, body: {} } }, { existing: acked })).rows.length, 1);

  const badBody = { day: today, quota: { identify: { count: 'x', total: 5 } } };
  const sameReason = [{ code: 'plantnet_usage_unparsed', context: { reason: 'bad_count', severity: 'error' } }];
  assertEquals((await run({ daily: { status: 200, body: badBody } }, { existing: sameReason })).rows, []);
  const otherReason = [{ code: 'plantnet_usage_unparsed', context: { reason: 'wrong_day', severity: 'error' } }];
  const r = await run({ daily: { status: 200, body: badBody } }, { existing: otherReason });
  assertEquals(r.rows.map((x) => (x.context as Record<string, unknown>).reason), ['bad_count']);
  assertEquals(r.lookups.some((q) => q.includes(`created_at=gte.${today}T00%3A00%3A00Z`)), true);
});

// A run that cannot do its job must not answer 200: the ops heartbeat only
// sees non-2xx answers from the cron.
Deno.test('plantnet-monitor: PLANTNET_API_KEY missing → 503, nothing sent', async () => {
  const env: Record<string, string | undefined> = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role', PLANTNET_API_KEY: undefined };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls++; return Promise.reject(new Error('no network expected')); };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }));
    assertEquals(res.status, 503);
    assertEquals((await res.json()).error, 'no_plantnet_key');
    assertEquals(calls, 0);
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

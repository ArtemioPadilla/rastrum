import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  checkResendBudget,
  emailErrorCode,
  exceedsBudget,
  recordResendSends,
  resendDailyLimit,
  sendCountedEmail,
  type UsageClient,
} from './email-budget.ts';
import type { ErrorSinkClient } from './error-reporter.ts';

const NOW = new Date('2026-12-20T15:00:00Z');

interface FakeDb {
  client: UsageClient;
  usage: Map<string, Record<string, unknown>>;
}

function fakeUsageDb(opts: { used?: number; readError?: boolean; writeError?: boolean } = {}): FakeDb {
  const usage = new Map<string, Record<string, unknown>>();
  if (opts.used !== undefined) usage.set('2026-12-20|resend', { used: opts.used });
  const client: UsageClient = {
    from: (_table: string) => ({
      select: (_cols: string) => ({
        eq: (_c1: string, date: string) => ({
          eq: (_c2: string, provider: string) => ({
            maybeSingle: () => Promise.resolve(opts.readError
              ? { data: null, error: { message: 'denied' } }
              : { data: (usage.get(`${date}|${provider}`) as { used?: number }) ?? null, error: null }),
          }),
        }),
      }),
      upsert: (row: Record<string, unknown>) => {
        if (opts.writeError) return Promise.resolve({ error: { message: 'denied' } });
        usage.set(`${row.date}|${row.provider}`, row);
        return Promise.resolve({ error: null });
      },
    }),
  };
  return { client, usage };
}

function fakeSink(): { sink: ErrorSinkClient; rows: Array<Record<string, unknown>> } {
  const rows: Array<Record<string, unknown>> = [];
  return {
    rows,
    sink: { from: () => ({ insert: (row) => { rows.push(row); return Promise.resolve({ error: null }); } }) },
  };
}

Deno.test('resendDailyLimit defaults to 100 and honours a valid override', () => {
  const before = Deno.env.get('RESEND_DAILY_LIMIT');
  try {
    Deno.env.delete('RESEND_DAILY_LIMIT');
    assertEquals(resendDailyLimit(), 100);
    Deno.env.set('RESEND_DAILY_LIMIT', '3000');
    assertEquals(resendDailyLimit(), 3000);
    Deno.env.set('RESEND_DAILY_LIMIT', 'lots');
    assertEquals(resendDailyLimit(), 100);
  } finally {
    if (before === undefined) Deno.env.delete('RESEND_DAILY_LIMIT'); else Deno.env.set('RESEND_DAILY_LIMIT', before);
  }
});

Deno.test('exceedsBudget: strictly over the limit, and only for a real batch', () => {
  assertEquals(exceedsBudget(90, 10, 100), false);
  assertEquals(exceedsBudget(90, 11, 100), true);
  assertEquals(exceedsBudget(150, 0, 100), false);
});

Deno.test('checkResendBudget: warn row before a fan-out would exceed the day', async () => {
  const { client } = fakeUsageDb({ used: 95 });
  const { sink, rows } = fakeSink();
  const r = await checkResendBudget(client, 'weekly-digest', 12, { now: NOW, sink });
  assertEquals(r, { sentToday: 95, limit: 100, wouldExceed: true });
  assertEquals(rows.length, 1);
  assertEquals(rows[0].function_name, 'weekly-digest');
  assertEquals(rows[0].code, 'resend_daily_budget_exceeded');
  assertEquals(rows[0].context, { sent_today: 95, planned: 12, limit: 100, severity: 'warn' });
});

Deno.test('checkResendBudget: within budget writes nothing', async () => {
  const { client } = fakeUsageDb({ used: 10 });
  const { sink, rows } = fakeSink();
  const r = await checkResendBudget(client, 'weekly-digest', 12, { now: NOW, sink });
  assertEquals(r.wouldExceed, false);
  assertEquals(rows.length, 0);
});

Deno.test('checkResendBudget: an unreadable counter is an error row, not a silent pass', async () => {
  const { client } = fakeUsageDb({ readError: true });
  const { sink, rows } = fakeSink();
  const r = await checkResendBudget(client, 'report', 1, { now: NOW, sink });
  assertEquals(r.sentToday, null);
  assertEquals(rows[0].code, 'resend_usage_read_failed');
  assertEquals((rows[0].context as Record<string, unknown>).severity, 'error');
});

Deno.test('recordResendSends accumulates into api_usage(provider=resend)', async () => {
  const { client, usage } = fakeUsageDb({ used: 40 });
  assertEquals(await recordResendSends(client, 'weekly-digest', 7, { now: NOW }), true);
  assertEquals(usage.get('2026-12-20|resend'), {
    date: '2026-12-20', provider: 'resend', used: 47, quota: 100, remaining: 53,
  });
  assertEquals(await recordResendSends(client, 'weekly-digest', 0, { now: NOW }), true);
  assertEquals((usage.get('2026-12-20|resend') as { used: number }).used, 47);
});

Deno.test('recordResendSends: an unreadable counter is never overwritten with a smaller total', async () => {
  const { client, usage } = fakeUsageDb({ used: 85, readError: true });
  const { sink, rows } = fakeSink();
  assertEquals(await recordResendSends(client, 'weekly-digest', 3, { now: NOW, sink }), false);
  assertEquals(usage.get('2026-12-20|resend'), { used: 85 });
  assertEquals(rows[0].code, 'resend_usage_read_failed');
  assertEquals(rows[0].context, { unrecorded_sends: 3, severity: 'error' });
});

Deno.test('recordResendSends: a failed write is reported', async () => {
  const { client } = fakeUsageDb({ writeError: true });
  const { sink, rows } = fakeSink();
  assertEquals(await recordResendSends(client, 'report', 1, { now: NOW, sink }), false);
  assertEquals(rows[0].code, 'resend_usage_write_failed');
});

Deno.test('emailErrorCode keeps the status, drops the provider body', () => {
  assertEquals(emailErrorCode('resend_429: {"message":"daily quota for a@b.c"}'), 'resend_429');
  assertEquals(emailErrorCode('network: dns error'), 'network');
  assertEquals(emailErrorCode(undefined), 'unknown');
  assertEquals(emailErrorCode('weird'), 'unknown');
});

Deno.test('sendCountedEmail: counts a success, records a failure, ignores a skip', async () => {
  const msg = { to: 'sponsor@example.org', subject: 's', html: 'h' };
  const ok = fakeUsageDb({ used: 1 });
  const okSink = fakeSink();
  await sendCountedEmail(ok.client, 'identify', msg, { now: NOW, sink: okSink.sink, send: () => Promise.resolve({ ok: true, id: 'x' }) });
  assertEquals((ok.usage.get('2026-12-20|resend') as { used: number }).used, 2);
  assertEquals(okSink.rows.length, 0);

  const bad = fakeUsageDb({ used: 1 });
  const badSink = fakeSink();
  await sendCountedEmail(bad.client, 'identify', msg, {
    now: NOW, sink: badSink.sink, send: () => Promise.resolve({ ok: false, error: 'resend_429: quota for sponsor@example.org' }),
  });
  assertEquals(badSink.rows.length, 1);
  assertEquals(badSink.rows[0].code, 'email_send_failed');
  assertEquals(badSink.rows[0].context, { reason: 'resend_429', severity: 'error' });
  assertEquals(JSON.stringify(badSink.rows[0]).includes('sponsor@example.org'), false);
  assertEquals((bad.usage.get('2026-12-20|resend') as { used: number }).used, 1);

  const skip = fakeUsageDb({ used: 1 });
  const skipSink = fakeSink();
  await sendCountedEmail(skip.client, 'identify', msg, {
    now: NOW, sink: skipSink.sink, send: () => Promise.resolve({ ok: false, skipped: true, error: 'no_api_key' }),
  });
  assertEquals(skipSink.rows.length, 0);
});

import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  recordFunctionError,
  sanitizeErrorMessage,
  setErrorSinkClientForTests,
  withErrorReporting,
  type ErrorSinkClient,
} from './error-reporter.ts';

type Row = Record<string, unknown>;

function fakeSink(opts: { fail?: boolean } = {}): { client: ErrorSinkClient; rows: Array<{ table: string; row: Row }> } {
  const rows: Array<{ table: string; row: Row }> = [];
  const client: ErrorSinkClient = {
    from(table: string) {
      return {
        insert(row: Row) {
          if (opts.fail) return Promise.resolve({ error: { message: 'denied' } });
          rows.push({ table, row });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  return { client, rows };
}

Deno.test('sanitizeErrorMessage drops URL query strings (PlantNet api-key)', () => {
  const msg = sanitizeErrorMessage(new TypeError(
    'error sending request for url (https://my-api.plantnet.org/v2/identify/all?api-key=2b10SECRETKEY&lang=es): connection reset',
  ));
  assert(msg !== null);
  assert(!msg.includes('2b10SECRETKEY'), msg);
  assertStringIncludes(msg, 'https://my-api.plantnet.org/v2/identify/all?[redacted]');
});

Deno.test('sanitizeErrorMessage masks bearer tokens, key prefixes and JWTs', () => {
  const raw = 'Bearer abc.def.ghi failed; key sk-ant-api03-AAAAAAAAAAAA; rst_ABCDEFGHIJKL; '
    + 'AIzaSyA1234567890123456789012; eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl; secret=hunter2';
  const msg = sanitizeErrorMessage(raw)!;
  for (const leaked of ['abc.def.ghi', 'sk-ant-api03-AAAA', 'rst_ABCDEFGHIJKL', 'AIzaSyA123', 'eyJhbGciOi', 'hunter2']) {
    assert(!msg.includes(leaked), `leaked ${leaked}: ${msg}`);
  }
});

Deno.test('sanitizeErrorMessage truncates and handles empty input', () => {
  assertEquals(sanitizeErrorMessage(undefined), null);
  assertEquals(sanitizeErrorMessage(''), null);
  assert(sanitizeErrorMessage('x'.repeat(1000))!.length <= 301);
});

Deno.test('recordFunctionError writes one row with severity in context', async () => {
  const { client, rows } = fakeSink();
  const ok = await recordFunctionError('plantnet-monitor', 'plantnet_quota_low', {
    severity: 'warn',
    context: { remaining: 10 },
    client,
  });
  assertEquals(ok, true);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].table, 'function_errors');
  assertEquals(rows[0].row.function_name, 'plantnet-monitor');
  assertEquals(rows[0].row.code, 'plantnet_quota_low');
  assertEquals(rows[0].row.context, { remaining: 10, severity: 'warn' });
  assertEquals(rows[0].row.actor_id, null);
  assertEquals(rows[0].row.error_message, null);
});

Deno.test('recordFunctionError defaults severity to error and reports a failed insert', async () => {
  const { client } = fakeSink({ fail: true });
  assertEquals(await recordFunctionError('x', 'y', { client }), false);
  const ok = fakeSink();
  await recordFunctionError('x', 'y', { client: ok.client });
  assertEquals((ok.rows[0].row.context as Row).severity, 'error');
});

Deno.test('recordFunctionError returns false without a client (no env)', async () => {
  setErrorSinkClientForTests(null);
  try {
    assertEquals(await recordFunctionError('x', 'y'), false);
  } finally {
    setErrorSinkClientForTests(undefined);
  }
});

Deno.test('withErrorReporting: a throw becomes 500 + unhandled_exception row', async () => {
  const { client, rows } = fakeSink();
  const wrapped = withErrorReporting('demo', () => {
    throw new Error('boom https://x.test/a?token=SECRET');
  }, { client });
  const res = await wrapped(new Request('http://localhost/', { method: 'POST', body: '{"secret":"body"}' }));
  assertEquals(res.status, 500);
  assertEquals((await res.json()).error, 'internal_error');
  assertEquals(rows.length, 1);
  assertEquals(rows[0].row.code, 'unhandled_exception');
  assertEquals(rows[0].row.context, { method: 'POST', severity: 'error' });
  const message = String(rows[0].row.error_message);
  assert(!message.includes('SECRET'), message);
  assert(!JSON.stringify(rows[0].row).includes('"body"'), 'request body must never be recorded');
});

Deno.test('withErrorReporting: a returned 5xx passes through and is recorded', async () => {
  const { client, rows } = fakeSink();
  const wrapped = withErrorReporting('demo', () => new Response('nope', { status: 503 }), { client });
  const res = await wrapped(new Request('http://localhost/'));
  assertEquals(res.status, 503);
  assertEquals(await res.text(), 'nope');
  assertEquals(rows.length, 1);
  assertEquals(rows[0].row.code, 'http_5xx');
  assertEquals(rows[0].row.context, { method: 'GET', status: 503, severity: 'error' });
});

Deno.test('withErrorReporting: 2xx/4xx write nothing; report5xx:false skips 5xx', async () => {
  const { client, rows } = fakeSink();
  await withErrorReporting('demo', () => new Response('ok'), { client })(new Request('http://localhost/'));
  await withErrorReporting('demo', () => new Response('bad', { status: 400 }), { client })(new Request('http://localhost/'));
  await withErrorReporting('demo', () => new Response('x', { status: 500 }), { client, report5xx: false })(new Request('http://localhost/'));
  assertEquals(rows.length, 0);
});

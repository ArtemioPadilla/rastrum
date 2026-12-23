import { assertEquals } from '@std/assert';
import { handler, refreshMaterializedViews } from './index.ts';

type Row = Record<string, unknown>;
const fakeSink = (rows: Row[]) => ({
  from: (table: string) => ({
    insert: (row: Row) => {
      rows.push({ table, ...row });
      return Promise.resolve({ error: null });
    },
  }),
});

Deno.test('refreshMaterializedViews: per-view word, the message only in function_errors', async () => {
  const db = {
    rpc(_fn: string, args: Record<string, unknown>) {
      return Promise.resolve({
        error: args.view_name === 'mv_recent_species' ? { message: 'lock timeout' } : null,
      });
    },
  };
  const rows: Row[] = [];
  assertEquals(await refreshMaterializedViews(db, undefined, fakeSink(rows)), {
    mv_user_observation_counts: 'ok',
    mv_recent_species: 'error',
  });
  assertEquals(rows.length, 1);
  assertEquals(rows[0].table, 'function_errors');
  assertEquals(rows[0].code, 'mv_refresh_failed');
  assertEquals(rows[0].error_message, 'lock timeout');
  assertEquals(rows[0].context, { view: 'mv_recent_species', severity: 'warn' });
});

Deno.test('refreshMaterializedViews: a rejected call is recorded, not thrown', async () => {
  const db = { rpc: () => Promise.reject(new Error('network down')) };
  const rows: Row[] = [];
  assertEquals(await refreshMaterializedViews(db, ['mv_a'], fakeSink(rows)), { mv_a: 'error' });
  assertEquals(rows.map((r) => r.error_message), ['network down']);
});

// The real failing path: supabase-js builders are thenable but have no
// .catch(), so the old code threw a TypeError on every run and answered 500
// after the stats recompute had succeeded.
Deno.test('recompute-user-stats: full run against PostgREST answers 200', async () => {
  const saved = ['CRON_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('CRON_SECRET', 'cron-test');
  Deno.env.set('SUPABASE_URL', 'http://supabase.test');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test');
  const rpcs: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    rpcs.push(url.replace('http://supabase.test/rest/v1/rpc/', ''));
    const body = url.endsWith('/recompute_user_stats') ? '42' : 'null';
    return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    assertEquals(res.status, 200);
    const json = await res.json();
    assertEquals(json.rows_updated, 42);
    assertEquals(json.materialized_views, { mv_user_observation_counts: 'ok', mv_recent_species: 'ok' });
    assertEquals(rpcs, ['recompute_user_stats', 'refresh_materialized_view_safely', 'refresh_materialized_view_safely']);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

// A failed recompute answers a code; the database's message (which can quote
// a value) is written to function_errors and nowhere else.
Deno.test('recompute-user-stats: a failed recompute answers a code, the message goes to function_errors', async () => {
  const saved = ['CRON_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('CRON_SECRET', 'cron-test');
  Deno.env.set('SUPABASE_URL', 'http://supabase.test');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test');
  const marker = ['row', 'value', 'marker'].join('-');
  const inserted: Row[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    if (req.url.endsWith('/rest/v1/function_errors')) {
      inserted.push(JSON.parse(await req.text()));
      return new Response(null, { status: 201 });
    }
    if (req.url.endsWith('/rpc/recompute_user_stats')) {
      return new Response(JSON.stringify({ code: '22P02', message: `invalid input syntax: "${marker}"` }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }));
    assertEquals(res.status, 500);
    const text = await res.text();
    assertEquals(JSON.parse(text), { ok: false, error: 'recompute_failed' });
    assertEquals(text.includes(marker), false);
    assertEquals(inserted.length, 1);
    assertEquals(inserted[0].code, 'recompute_failed');
    assertEquals(inserted[0].context, { sqlstate: '22P02', severity: 'error' });
    assertEquals(String(inserted[0].error_message).includes(marker), true);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

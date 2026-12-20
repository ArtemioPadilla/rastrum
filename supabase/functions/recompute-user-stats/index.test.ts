import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler, refreshMaterializedViews } from './index.ts';

Deno.test('refreshMaterializedViews: per-view result, errors are non-fatal', async () => {
  const db = {
    rpc(_fn: string, args: Record<string, unknown>) {
      return Promise.resolve({
        error: args.view_name === 'mv_recent_species' ? { message: 'lock timeout' } : null,
      });
    },
  };
  assertEquals(await refreshMaterializedViews(db), {
    mv_user_observation_counts: 'ok',
    mv_recent_species: 'error: lock timeout',
  });
});

Deno.test('refreshMaterializedViews: a rejected call is recorded, not thrown', async () => {
  const db = { rpc: () => Promise.reject(new Error('network down')) };
  assertEquals(await refreshMaterializedViews(db, ['mv_a']), { mv_a: 'error: network down' });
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

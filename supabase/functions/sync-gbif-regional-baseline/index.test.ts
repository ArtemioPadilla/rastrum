/**
 * Cron-only: deployed --no-verify-jwt (deploy-functions.yml CRON_ONLY), so
 * the X-Cron-Secret check is the only gate. Without it, anyone could make
 * the function hammer GBIF and rewrite regional_taxa_baseline.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

const URL = 'http://localhost/functions/v1/sync-gbif-regional-baseline';

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved = Object.keys(vars).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(vars)) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  try { await fn(); } finally {
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

/** Fails the test if the handler reaches any network (GBIF or PostgREST). */
async function noNetwork(fn: () => Promise<void>) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls++; return Promise.reject(new Error('network not allowed in this test')); };
  try { await fn(); } finally { globalThis.fetch = original; }
  assertEquals(calls, 0);
}

Deno.test('sync-gbif-regional-baseline: no X-Cron-Secret → 403, nothing fetched', async () => {
  await withEnv({ CRON_SECRET: 'expected' }, () => noNetwork(async () => {
    const res = await handler(new Request(URL, { method: 'POST' }));
    assertEquals(res.status, 403);
    await res.body?.cancel();
  }));
});

Deno.test('sync-gbif-regional-baseline: wrong X-Cron-Secret → 403', async () => {
  await withEnv({ CRON_SECRET: 'expected' }, () => noNetwork(async () => {
    const res = await handler(new Request(URL, { method: 'POST', headers: { 'x-cron-secret': 'wrong' } }));
    assertEquals(res.status, 403);
    await res.body?.cancel();
  }));
});

Deno.test('sync-gbif-regional-baseline: a JWT is not a cron secret → 403', async () => {
  await withEnv({ CRON_SECRET: 'expected' }, () => noNetwork(async () => {
    const res = await handler(new Request(URL, { method: 'POST', headers: { authorization: 'Bearer eyJhbGciOi.x.y' } }));
    assertEquals(res.status, 403);
    await res.body?.cancel();
  }));
});

Deno.test('sync-gbif-regional-baseline: CRON_SECRET unset on the function → 500, fails closed', async () => {
  await withEnv({ CRON_SECRET: undefined }, () => noNetwork(async () => {
    const res = await handler(new Request(URL, { method: 'POST', headers: { 'x-cron-secret': 'anything' } }));
    assertEquals(res.status, 500);
    await res.body?.cancel();
  }));
});

Deno.test('sync-gbif-regional-baseline: correct secret passes the gate', async () => {
  await withEnv({ CRON_SECRET: 'expected', SUPABASE_URL: undefined, SUPABASE_SERVICE_ROLE_KEY: undefined }, () => noNetwork(async () => {
    const res = await handler(new Request(URL, { method: 'POST', headers: { 'x-cron-secret': 'expected' } }));
    // Past the gate; stops at the missing-config check before any network.
    assertEquals(res.status, 500);
    assertEquals(await res.text(), 'Function not configured');
  }));
});

// ── status: a run that wrote nothing is not a success ──

async function runSync(w: { gbifStatus?: (country: string) => number; dbFails?: boolean }) {
  let upserts = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new globalThis.URL(req.url);
    if (u.hostname === 'api.gbif.org') {
      const status = w.gbifStatus?.(u.searchParams.get('country') ?? '') ?? 200;
      return new Response(JSON.stringify({ count: 42 }), { status, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/rest/v1/regional_taxa_baseline') {
      if (w.dbFails) return new Response(JSON.stringify({ message: 'down' }), { status: 500, headers: { 'content-type': 'application/json' } });
      upserts++;
      return new Response(null, { status: 201 });
    }
    throw new Error(`unexpected ${req.method} ${u.href}`);
  };
  let res: Response;
  try {
    await withEnv({ CRON_SECRET: 'expected', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' }, async () => {
      res = await handler(new Request(URL, { method: 'POST', headers: { 'x-cron-secret': 'expected' } }), { sleep: () => Promise.resolve() });
    });
  } finally {
    globalThis.fetch = original;
  }
  return { status: res!.status, body: await res!.json(), upserts };
}

Deno.test('sync-gbif-regional-baseline: every row refreshed → 200', async () => {
  const r = await runSync({});
  assertEquals(r.status, 200);
  assertEquals(r.body.upserted, 30);
  assertEquals(r.body.errors, []);
});

Deno.test('sync-gbif-regional-baseline: some GBIF requests failed → 207', async () => {
  const r = await runSync({ gbifStatus: (c) => (c === 'MX' ? 503 : 200) });
  assertEquals(r.status, 207);
  assertEquals(r.body.upserted, 27);
});

Deno.test('sync-gbif-regional-baseline: every GBIF request failed → 502', async () => {
  const r = await runSync({ gbifStatus: () => 503 });
  assertEquals(r.status, 502);
  assertEquals(r.body.upserted, 0);
  assertEquals(r.body.errors.length, 30);
});

Deno.test('sync-gbif-regional-baseline: every database write failed → 502', async () => {
  const r = await runSync({ dbFails: true });
  assertEquals(r.status, 502);
  assertEquals(r.upserts, 0);
});

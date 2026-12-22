/**
 * refresh-conservation-status moves through the table: the batch is the
 * never-asked / longest-ago-asked taxa, marked before GBIF is asked, and a
 * taxon with no IUCN category is not picked again just for having none.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

type Taxon = { id: string; scientific_name: string; gbif_taxon_key: number; iucn_category: string | null };
type W = { taxa: Taxon[]; gbif?: (key: number) => { status: number; body?: unknown }; failMark?: boolean; body?: unknown };

async function run(w: W) {
  const env = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const log: string[] = [];
  let query: URLSearchParams | null = null;
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.hostname === 'api.gbif.org') {
      const key = Number(u.pathname.split('/')[3]);
      log.push(`gbif:${key}`);
      const r = w.gbif?.(key) ?? { status: 204 };
      return r.status === 204 ? new Response(null, { status: 204 }) : reply(r.body ?? {}, r.status);
    }
    if (u.pathname === '/rest/v1/taxa' && req.method === 'GET') { query = u.searchParams; return reply(w.taxa); }
    if (u.pathname === '/rest/v1/taxa' && req.method === 'PATCH') {
      const body = await req.json();
      if ('conservation_attempted_at' in body) {
        log.push(`mark:${u.searchParams.get('id')}`);
        return w.failMark ? reply({ message: 'down' }, 500) : new Response(null, { status: 204 });
      }
      log.push(`update:${u.searchParams.get('id')}:${Object.keys(body).sort().join(',')}`);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${req.method} ${u.href}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', {
      method: 'POST', headers: { 'x-cron-secret': 'cron', 'content-type': 'application/json' },
      body: JSON.stringify(w.body ?? {}),
    }), { sleep: () => Promise.resolve() });
    return { status: res.status, body: await res.json(), log, query: query as URLSearchParams | null };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const taxon = (n: number, iucn: string | null = null): Taxon => ({ id: `t${n}`, scientific_name: `Sp ${n}`, gbif_taxon_key: n, iucn_category: iucn });

Deno.test('refresh-conservation-status: delta picks never/longest-ago asked taxa, not "no category" ones again', async () => {
  const r = await run({ taxa: [] });
  const q = r.query!;
  assertEquals(q.get('order'), 'conservation_attempted_at.asc.nullsfirst');
  const or = q.get('or') ?? '';
  assertEquals(or.startsWith('(conservation_synced_at.is.null,conservation_synced_at.lt.'), true);
  assertEquals(or.includes('iucn_category'), false);
});

Deno.test('refresh-conservation-status: backfill also goes longest-ago asked first', async () => {
  const r = await run({ taxa: [], body: { backfill: true } });
  assertEquals(r.query!.get('order'), 'conservation_attempted_at.asc.nullsfirst');
  assertEquals(r.query!.get('or'), null);
});

Deno.test('refresh-conservation-status: marks the batch before asking GBIF; no category still counts as checked', async () => {
  const r = await run({ taxa: [taxon(1), taxon(2)] });
  assertEquals(r.status, 200);
  assertEquals(r.log[0], 'mark:in.(t1,t2)');
  assertEquals(r.log.filter((l) => l.startsWith('gbif:')), ['gbif:1', 'gbif:2']);
  assertEquals(r.log.filter((l) => l.startsWith('update:')), ['update:eq.t1:conservation_synced_at', 'update:eq.t2:conservation_synced_at']);
});

Deno.test('refresh-conservation-status: a batch that cannot be marked asks GBIF nothing → 500', async () => {
  const r = await run({ taxa: [taxon(1)], failMark: true });
  assertEquals(r.status, 500);
  assertEquals(r.log.filter((l) => l.startsWith('gbif:')), []);
});

Deno.test('refresh-conservation-status: every GBIF request failed → 502, ok false; some → 200 with errors', async () => {
  const all = await run({ taxa: [taxon(1), taxon(2)], gbif: () => ({ status: 503 }) });
  assertEquals(all.status, 502);
  assertEquals(all.body.ok, false);
  const some = await run({ taxa: [taxon(1), taxon(2)], gbif: (k) => ({ status: k === 1 ? 503 : 204 }) });
  assertEquals(some.status, 200);
  assertEquals(some.body.errors.length, 1);
});

Deno.test('refresh-conservation-status: no cron secret → 401', async () => {
  Deno.env.set('CRON_SECRET', 'cron');
  const res = await handler(new Request('http://localhost/', { method: 'POST' }));
  assertEquals(res.status, 401);
  await res.body?.cancel();
});

Deno.test('refresh-conservation-status: a large backfill is marked in chunks of at most 100 ids', async () => {
  const many = Array.from({ length: 250 }, (_, i) => taxon(i + 1));
  const r = await run({ taxa: many, body: { backfill: true, limit: 250 } });
  const marks = r.log.filter((l) => l.startsWith('mark:'));
  assertEquals(marks.length, 3);
  for (const m of marks) assertEquals(m.slice('mark:in.('.length, -1).split(',').length <= 100, true);
  assertEquals(marks.flatMap((m) => m.slice('mark:in.('.length, -1).split(',')).length, 250);
});

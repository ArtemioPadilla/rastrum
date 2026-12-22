/**
 * recompute-streaks answers 200 only when every opted-in user was
 * recomputed; a failed read or recompute is a 500 the heartbeat sees.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

type World = { failRead?: boolean; failFor?: string[]; users?: string[] };

async function run(w: World) {
  const env = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const calls: string[] = [];
  const original = globalThis.fetch;
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(req.url).pathname;
    if (path === '/rest/v1/users') {
      return w.failRead ? reply({ message: 'down' }, 500) : reply((w.users ?? []).map((id) => ({ id })));
    }
    if (path === '/rest/v1/rpc/recompute_streak') {
      const { p_user_id } = await req.json();
      calls.push(p_user_id);
      return (w.failFor ?? []).includes(p_user_id) ? reply({ message: 'boom' }, 500) : reply(null);
    }
    throw new Error(`unexpected ${req.method} ${path}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }));
    return { status: res.status, body: await res.json(), calls };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

Deno.test('recompute-streaks: every user recomputed → 200 with counts', async () => {
  const r = await run({ users: ['a', 'b'] });
  assertEquals(r.status, 200);
  assertEquals(r.body, { processed: 2, total: 2 });
  assertEquals(r.calls, ['a', 'b']);
});

Deno.test('recompute-streaks: a failed user read is a 500, not "0 users"', async () => {
  const r = await run({ failRead: true });
  assertEquals(r.status, 500);
  assertEquals(r.body.error, 'users_read_failed');
});

Deno.test('recompute-streaks: a failed recompute is a 500 with the counts; the rest still run', async () => {
  const r = await run({ users: ['a', 'b', 'c'], failFor: ['b'] });
  assertEquals(r.status, 500);
  assertEquals(r.body, { error: 'recompute_failed', processed: 2, failed: 1, total: 3 });
  assertEquals(r.calls, ['a', 'b', 'c']);
});

Deno.test('recompute-streaks: no secret → 403', async () => {
  Deno.env.set('CRON_SECRET', 'cron');
  const res = await handler(new Request('http://localhost/', { method: 'POST' }));
  assertEquals(res.status, 403);
});

/**
 * A failed read never lets a follow through as if it had worked, against a
 * stand-in for Supabase Auth and PostgREST: an unknown rate count is not
 * zero, and an unreadable privacy setting is not "public".
 */
import { assertEquals } from '@std/assert';

// ./index.ts reads its env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
const { handler } = await import('./index.ts');

const ME = '22222222-2222-4222-8222-222222222222';
const THEM = '33333333-3333-4333-8333-333333333333';
type Reply = { status: number; body: unknown };
const okR = (body: unknown = null): Reply => ({ status: 200, body });
const failR: Reply = { status: 500, body: { code: "XX000", message: "boom" } };

/** Routes keyed by "METHOD /path"; every request is recorded. */
function stub(routes: Record<string, Reply>) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? "GET"} ${u.pathname}`;
    seen.push(key);
    const r = u.pathname === "/auth/v1/user" ? okR({ id: ME, aud: "authenticated", role: "authenticated" }) : routes[key] ?? okR([]);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}
const loose = { sanitizeOps: false, sanitizeResources: false };

const follow = () => handler(new Request('http://localhost/', {
  method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'follow', target_user_id: THEM }),
}));

for (const [label, routes, code] of [
  ['the rate count fails', { 'HEAD /rest/v1/follows': failR }, 'rate_check_failed'],
  ["the target's privacy setting cannot be read", { 'GET /rest/v1/users': failR }, 'target_read_failed'],
] as const) {
  Deno.test({ name: `follow: when ${label} → 503, no follow written`, ...loose, fn: async () => {
    const s = stub(routes);
    try {
      const res = await follow();
      assertEquals(res.status, 503);
      assertEquals((await res.json()).error, code);
      assertEquals(s.seen.includes('POST /rest/v1/follows'), false);
    } finally {
      s.restore();
    }
  } });
}

Deno.test({ name: 'follow: a private profile is followed as pending', ...loose, fn: async () => {
  const s = stub({ 'GET /rest/v1/users': okR({ profile_privacy: { profile: 'private' } }) });
  try {
    const res = await follow();
    assertEquals(res.status, 200);
    assertEquals((await res.json()).status, 'pending');
  } finally {
    s.restore();
  }
} });

for (const action of ['unfollow', 'accept', 'reject', 'remove']) {
  Deno.test({ name: `follow: \`${action}\` is never rate-limited, also when the count fails`, ...loose, fn: async () => {
    const s = stub({ 'HEAD /rest/v1/follows': failR });
    try {
      const res = await handler(new Request('http://localhost/', {
        method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
        body: JSON.stringify({ action, target_user_id: THEM, follower_id: THEM }),
      }));
      assertEquals(res.status === 503 || res.status === 429, false);
      await res.body?.cancel();
    } finally {
      s.restore();
    }
  } });
}

Deno.test({ name: 'follow: a target that is not a user id is a 400, not a failed read', ...loose, fn: async () => {
  const s = stub({});
  try {
    const res = await handler(new Request('http://localhost/', {
      method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'follow', target_user_id: 'someone' }),
    }));
    assertEquals(res.status, 400);
    assertEquals((await res.json()).error, 'bad_target');
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'follow: `remove` deletes only the follow of the caller by the follower named', ...loose, fn: async () => {
  const real = globalThis.fetch;
  const deletes: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (u.pathname === '/auth/v1/user') {
      return new Response(JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if ((init?.method ?? 'GET') === 'DELETE') deletes.push(`${u.pathname}?${u.searchParams.toString()}`);
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const res = await handler(new Request('http://localhost/', {
      method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove', follower_id: THEM }),
    }));
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assertEquals(deletes, [`/rest/v1/follows?follower_id=eq.${THEM}&followee_id=eq.${ME}`]);
  } finally {
    globalThis.fetch = real;
  }
} });

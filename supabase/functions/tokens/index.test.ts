/**
 * Smoke contract tests for the `tokens` Edge Function (#1031 Tier 1a).
 *
 * Pinned behavior:
 *   1. OPTIONS preflight returns 200 with CORS headers.
 *   2. No Authorization header → 401 (Missing Authorization header).
 *   3. Authorization header without "Bearer " prefix yields a JWT-less path
 *      that still 401s once Supabase rejects the empty token.
 *
 *   4. A valid JWT creates an rst_* token, storing its hash and never the token.
 *   5. Scopes outside the allowlist → 400, nothing stored.
 *
 * Revocation against a real database stays integration-only.
 */

import { assertEquals } from '@std/assert';

// tokens/index.ts constructs the supabase client inside each handler
// invocation (not at module top), so the pin needs to be in place
// before any handler call — not just before import.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');

import { handler } from './index.ts';

Deno.test('tokens: OPTIONS preflight → 200 with CORS', async () => {
  const res = await handler(new Request('http://localhost/tokens', { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), '*');
});

Deno.test({
  name: 'tokens: GET without Authorization → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request('http://localhost/tokens', { method: 'GET' }));
    assertEquals(res.status, 401);
    const body = await res.json();
    assertEquals(body.error, 'Missing Authorization header');
  },
});

Deno.test({
  name: 'tokens: POST without Authorization → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request('http://localhost/tokens', { method: 'POST', body: '{}' }));
    assertEquals(res.status, 401);
  },
});

Deno.test({
  name: 'tokens: DELETE without Authorization → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request('http://localhost/tokens/abc', { method: 'DELETE' }));
    assertEquals(res.status, 401);
  },
});

// Past auth, against a stand-in for Supabase Auth and PostgREST.
const ME = '22222222-2222-4222-8222-222222222222';
function stubSupabase() {
  const real = globalThis.fetch;
  const inserts: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return reply(200, { id: ME, aud: 'authenticated', role: 'authenticated' });
    if (u.pathname === '/rest/v1/user_api_tokens' && init?.method === 'POST') {
      const row = JSON.parse(String(init.body));
      inserts.push(row);
      const { token_hash: _hash, user_id: _user, ...rest } = row;
      return reply(201, { id: 't-1', created_at: '2026-12-22T12:00:00Z', ...rest });
    }
    return reply(200, []);
  }) as typeof fetch;
  return { inserts, restore: () => { globalThis.fetch = real; } };
}

const post = (body: unknown) => new Request('http://localhost/tokens', {
  method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.test({
  name: 'tokens: POST with valid JWT creates rst_* token, storing only its hash',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const stub = stubSupabase();
    try {
      const res = await handler(post({ name: 'laptop', scopes: ['observe'] }));
      assertEquals(res.status, 201);
      const body = await res.json();
      assertEquals(body.token.startsWith('rst_'), true);
      assertEquals(stub.inserts.length, 1);
      const row = stub.inserts[0];
      assertEquals(row.user_id, ME);
      assertEquals(row.scopes, ['observe']);
      assertEquals(row.prefix, body.token.slice(0, 12));
      assertEquals(JSON.stringify(row).includes(body.token), false);
      const hash = await sha256Hex(body.token);
      assertEquals(row.token_hash, hash);
    } finally {
      stub.restore();
    }
  },
});

Deno.test({
  name: 'tokens: POST validates scope allowlist',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const stub = stubSupabase();
    try {
      const bad = await handler(post({ scopes: ['observe', 'superuser'] }));
      assertEquals(bad.status, 400);
      assertEquals((await bad.json()).error, 'Invalid scopes: superuser');
      const notList = await handler(post({ scopes: 'observe' }));
      assertEquals(notList.status, 400);
      await notList.body?.cancel();
      assertEquals(stub.inserts.length, 0);
    } finally {
      stub.restore();
    }
  },
});

// The admin scope, against a stand-in that answers has_role as asked.
function stubRoles(answer: { status: number; body: unknown }) {
  const real = globalThis.fetch;
  const inserts: unknown[] = [];
  const roleCalls: unknown[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return reply(200, { id: 'u-1', aud: 'authenticated', role: 'authenticated' });
    if (u.pathname === '/rest/v1/rpc/has_role') { roleCalls.push(JSON.parse(String(init?.body))); return reply(answer.status, answer.body); }
    if (u.pathname === '/rest/v1/user_api_tokens' && init?.method === 'POST') {
      inserts.push(JSON.parse(String(init.body)));
      return reply(201, { id: 't-1', name: 'x', prefix: 'rst_x', scopes: ['admin'], expires_at: null, created_at: 'now' });
    }
    return reply(200, []);
  }) as typeof fetch;
  return { inserts, roleCalls, restore: () => { globalThis.fetch = real; } };
}

const adminScope = () => new Request('http://localhost/tokens', {
  method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'ops', scopes: ['observe', 'admin'] }),
});

for (const [label, answer, status] of [
  ['a user without the admin role', { status: 200, body: false }, 403],
  ['a failed role check', { status: 500, body: { message: 'down' } }, 503],
] as const) {
  Deno.test({
    name: `tokens: the admin scope for ${label} → ${status}, nothing stored`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const stub = stubRoles(answer);
      try {
        const res = await handler(adminScope());
        assertEquals(res.status, status);
        await res.body?.cancel();
        assertEquals(stub.roleCalls, [{ uid: 'u-1', r: 'admin' }]);
        assertEquals(stub.inserts.length, 0);
      } finally {
        stub.restore();
      }
    },
  });
}

Deno.test({
  name: 'tokens: an admin gets a token with the admin scope; other scopes never ask for the role',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const stub = stubRoles({ status: 200, body: true });
    try {
      const res = await handler(adminScope());
      assertEquals(res.status, 201);
      await res.body?.cancel();
      assertEquals(stub.inserts.length, 1);
      const plain = await handler(new Request('http://localhost/tokens', {
        method: 'POST', headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
        body: JSON.stringify({ scopes: ['observe', 'read_all'] }),
      }));
      assertEquals(plain.status, 201);
      await plain.body?.cancel();
      assertEquals(stub.roleCalls.length, 1);
    } finally {
      stub.restore();
    }
  },
});

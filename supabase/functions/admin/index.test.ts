import { assertEquals } from '@std/assert';

// ./index.ts and its auth helpers read the env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
const { handler } = await import('./index.ts');

const URL = 'http://localhost/functions/v1/admin';

Deno.test('admin: GET → 405 (POST-only)', async () => {
  const res = await handler(new Request(URL, { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('admin: OPTIONS → 200 (CORS preflight)', async () => {
  const res = await handler(new Request(URL, { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
});

Deno.test('admin: malformed JSON → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad',
  }));
  assertEquals(res.status, 400);
  const body = await res.json();
  assertEquals(body.error, 'invalid json');
});

Deno.test('admin: missing action → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'because tests are good' }),
  }));
  assertEquals(res.status, 400);
});

Deno.test('admin: missing reason → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'role.grant' }),
  }));
  assertEquals(res.status, 400);
});

Deno.test('admin: unknown action → 400', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'nope.fake', reason: 'because tests are good' }),
  }));
  assertEquals(res.status, 400);
});

// Auth and the role gate, against a stand-in for Supabase Auth and
// PostgREST: no request reaches a handler without a valid JWT and the role
// the action needs.
function stubSupabase(user: { status: number; body: unknown }, roles: unknown[]) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string) => {
    // globalThis.URL: this file's URL constant is the endpoint.
    const u = new globalThis.URL(typeof input === 'string' ? input : input instanceof globalThis.URL ? input.href : input.url);
    seen.push(u.pathname);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return reply(user.status, user.body);
    if (u.pathname === '/rest/v1/user_roles') return reply(200, roles);
    return reply(200, []);
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
// Shaped like a JWT (supabase-js reads it before asking Auth); never verified here.
const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const USER_JWT = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u-1', role: 'authenticated', exp: 4102444800 })}.sig`;
const grant = JSON.stringify({ action: 'role.grant', reason: 'because tests are good', payload: {} });

Deno.test({ name: 'admin: missing Authorization → 401, nothing read', ...loose, fn: async () => {
  const stub = stubSupabase({ status: 200, body: {} }, []);
  try {
    const res = await handler(new Request(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: grant }));
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error, 'missing bearer token');
    assertEquals(stub.seen, []);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: 'admin: a JWT Supabase Auth rejects → 401', ...loose, fn: async () => {
  const stub = stubSupabase({ status: 401, body: { message: 'invalid JWT' } }, []);
  try {
    const res = await handler(new Request(URL, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer not-a-jwt' }, body: grant,
    }));
    assertEquals(res.status, 401);
    assertEquals(stub.seen, ['/auth/v1/user']);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: 'admin: a signed-in user without the role → 403, no audit row', ...loose, fn: async () => {
  const stub = stubSupabase({ status: 200, body: { id: 'u-1', aud: 'authenticated', role: 'authenticated' } }, []);
  try {
    const res = await handler(new Request(URL, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_JWT}` }, body: grant,
    }));
    assertEquals(res.status, 403);
    assertEquals((await res.json()).error, 'requires admin');
    assertEquals(stub.seen, ['/auth/v1/user', '/rest/v1/user_roles']);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: 'admin: an admin sending an invalid payload → 400, not 500', ...loose, fn: async () => {
  const stub = stubSupabase(
    { status: 200, body: { id: 'u-1', aud: 'authenticated', role: 'authenticated' } },
    [{ role: 'admin', revoked_at: null, expires_at: null }],
  );
  try {
    const res = await handler(new Request(URL, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_JWT}` }, body: grant,
    }));
    assertEquals(res.status, 400);
    assertEquals((await res.json()).error, 'invalid payload');
    assertEquals(stub.seen.includes('/rest/v1/admin_audit'), false);
  } finally {
    stub.restore();
  }
} });

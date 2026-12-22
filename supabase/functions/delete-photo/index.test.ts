import { assertEquals } from '@std/assert';

// delete-photo checks env vars before auth and returns 500 if any are
// missing — pin all three to local fixtures before import so the
// auth/validation paths are reachable.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');

const { handler } = await import('./index.ts');

const URL = 'http://localhost/functions/v1/delete-photo';

Deno.test('delete-photo: GET → 405 (POST-only)', async () => {
  const res = await handler(new Request(URL, { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('delete-photo: OPTIONS → 204 (CORS preflight)', async () => {
  const res = await handler(new Request(URL, { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
});

Deno.test('delete-photo: POST missing Authorization → 401', async () => {
  const res = await handler(new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ observation_id: 'x', media_id: 'y' }),
  }));
  assertEquals(res.status, 401);
});

// Past auth, against a stand-in for Supabase Auth and PostgREST: the body is
// checked, and only the observer reaches the delete RPC.
const ME = '22222222-2222-4222-8222-222222222222';
function stubSupabase(observation: { id: string; observer_id: string } | null) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string) => {
    // globalThis.URL: this file's URL constant is the endpoint.
    const u = new globalThis.URL(typeof input === 'string' ? input : input instanceof globalThis.URL ? input.href : input.url);
    seen.push(u.pathname);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return reply(200, { id: ME, aud: 'authenticated', role: 'authenticated' });
    if (u.pathname === '/rest/v1/observations') return reply(200, observation);
    return reply(200, null);
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const post = (body: string) => new Request(URL, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer user-jwt' }, body,
});

Deno.test({ name: 'delete-photo: POST with JWT but malformed body → 400', ...loose, fn: async () => {
  const stub = stubSupabase(null);
  try {
    const bad = await handler(post('{nope'));
    assertEquals(bad.status, 400);
    assertEquals(await bad.text(), 'Invalid JSON');
    const noMedia = await handler(post(JSON.stringify({ observation_id: 'o-1' })));
    assertEquals(noMedia.status, 400);
    assertEquals(await noMedia.text(), 'Missing media_id');
    assertEquals(stub.seen.filter((p) => p !== '/auth/v1/user'), []);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: "delete-photo: someone else's observation → 403, the RPC is never called", ...loose, fn: async () => {
  const stub = stubSupabase({ id: 'o-1', observer_id: '33333333-3333-4333-8333-333333333333' });
  try {
    const res = await handler(post(JSON.stringify({ observation_id: 'o-1', media_id: 'm-1' })));
    assertEquals(res.status, 403);
    await res.body?.cancel();
    assertEquals(stub.seen.some((p) => p.startsWith('/rest/v1/rpc/')), false);
  } finally {
    stub.restore();
  }
} });

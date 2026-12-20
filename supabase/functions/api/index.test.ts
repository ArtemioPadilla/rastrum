import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

// supabase-js refuses to instantiate with undefined URL/key; the
// dispatcher constructs the client at the top of every request, so
// fixtures here pin both before the import.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-anon-key');

const { handler } = await import('./index.ts');

const URL = 'http://localhost/functions/v1/api/observe';

Deno.test('api: OPTIONS → 200 (CORS preflight)', async () => {
  const res = await handler(new Request(URL, { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
});

Deno.test({
  name: 'api: missing Authorization → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lat: 0, lng: 0 }),
    }));
    assertEquals(res.status, 401);
  },
});

Deno.test({
  name: 'api: non-rst_ token → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { authorization: 'Bearer not-an-rst-token', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }));
    assertEquals(res.status, 401);
  },
});

Deno.test({
  name: 'api: GET without token → 401',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request('http://localhost/functions/v1/api/observations', {
      method: 'GET',
    }));
    assertEquals(res.status, 401);
  },
});

// TODO: happy-path POST /api/observe requires a real supabase fixture
// (valid token row + RLS-passing insert). Out of scope for Tier 1a.
Deno.test.ignore('api: POST /api/observe with valid token → 201', () => {});

// identify writes onto observation_id only when the acting user owns it, so
// /api/identify must forward the token's user as actor_user_id.
Deno.test({
  name: 'api: /identify forwards the token user as actor_user_id',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const forwarded: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const u = new globalThis.URL(req.url);
      if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'GET') {
        return new Response(JSON.stringify([{ id: 'tok-1', user_id: 'token-user', scopes: ['identify'], expires_at: null }]),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname === '/rest/v1/user_api_tokens') return new Response(null, { status: 204 });
      if (u.pathname === '/functions/v1/identify') {
        forwarded.push(await req.json());
        return new Response(JSON.stringify({ scientific_name: 'X' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fetch ${req.method} ${u.href}`);
    };
    try {
      const res = await handler(new Request('http://localhost/functions/v1/api/identify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer rst_testtoken' },
        body: JSON.stringify({ image_url: 'https://media.rastrum.org/x.jpg', observation_id: 'obs-1' }),
      }));
      assertEquals(res.status, 200);
      await res.body?.cancel();
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertEquals(forwarded.length, 1);
    assertEquals(forwarded[0].observation_id, 'obs-1');
    assertEquals(forwarded[0].actor_user_id, 'token-user');
  },
});

// last_used_at used to be a PostgREST builder that was never awaited, so the
// PATCH was never sent. It must be sent, and its failure must not fail the
// request.
for (const patchStatus of [204, 500]) {
  Deno.test({
    name: `api: an authenticated call sends the last_used_at PATCH (PATCH answers ${patchStatus})`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const patches: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const u = new globalThis.URL(req.url);
        if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'GET') {
          return new Response(JSON.stringify([{ id: 'tok-1', user_id: 'token-user', scopes: ['identify'], expires_at: null }]),
            { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'PATCH') {
          patches.push(`${u.search} ${await req.text()}`);
          return new Response(patchStatus >= 400 ? '{"message":"x"}' : null, { status: patchStatus });
        }
        if (u.pathname === '/rest/v1/function_errors') return new Response(null, { status: 201 });
        if (u.pathname === '/functions/v1/identify') {
          return new Response(JSON.stringify({ scientific_name: 'X' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected fetch ${req.method} ${u.href}`);
      };
      try {
        const res = await handler(new Request('http://localhost/functions/v1/api/identify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer rst_testtoken' },
          body: JSON.stringify({ image_url: 'https://media.rastrum.org/x.jpg' }),
        }));
        assertEquals(res.status, 200);
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, 10));
      } finally {
        globalThis.fetch = originalFetch;
      }
      assertEquals(patches.length, 1);
      assertEquals(patches[0].includes('id=eq.tok-1'), true);
      assertEquals(patches[0].includes('last_used_at'), true);
    },
  });
}

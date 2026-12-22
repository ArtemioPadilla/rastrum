import { assertEquals } from '@std/assert';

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

// ── every route is gated by a scope a user can choose ──
const ROUTE_SCOPES: Array<[method: string, path: string, scope: string]> = [
  ['POST', 'observe', 'observe'],
  ['POST', 'identify', 'identify'],
  ['POST', 'upload-url', 'observe'],
  ['GET', 'observations', 'observe'],
  ['GET', 'export', 'export'],
];

Deno.test('api: every route is in the scope table, every scope can be chosen', async () => {
  const { TOKEN_SCOPES } = await import('../_shared/token-scopes.ts');
  const src = await Deno.readTextFile(new globalThis.URL('./index.ts', import.meta.url));
  const routes = [...src.matchAll(/req\.method === '(\w+)' && path === '([\w-]+)'/g)].map((m) => `${m[1]} ${m[2]}`);
  assertEquals(routes.sort(), ROUTE_SCOPES.map(([m, p]) => `${m} ${p}`).sort());
  for (const [, , scope] of ROUTE_SCOPES) assertEquals((TOKEN_SCOPES as readonly string[]).includes(scope), true, scope);
});

for (const [method, path, scope] of ROUTE_SCOPES) {
  Deno.test({
    name: `api: ${method} /api/${path} is refused without scope '${scope}'`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const { TOKEN_SCOPES, RETIRED_SCOPES } = await import('../_shared/token-scopes.ts');
      const others = [...TOKEN_SCOPES, ...RETIRED_SCOPES].filter((s) => s !== scope);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const u = new globalThis.URL(req.url);
        if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'GET') {
          return new Response(JSON.stringify([{ id: 'tok-s', user_id: 'token-user', scopes: others, expires_at: null }]),
            { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.pathname === '/rest/v1/user_api_tokens') return new Response(null, { status: 204 });
        throw new Error(`route code reached: ${req.method} ${u.pathname}`);
      };
      try {
        const res = await handler(new Request(`http://localhost/functions/v1/api/${path}`, {
          method,
          headers: { 'content-type': 'application/json', authorization: 'Bearer rst_testtoken' },
          body: method === 'POST' ? JSON.stringify({ image_url: 'https://media.rastrum.org/x.jpg' }) : undefined,
        }));
        assertEquals(res.status, 401);
        await res.body?.cancel();
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  });
}

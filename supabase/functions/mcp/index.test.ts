import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

// The JSON-RPC dispatcher constructs a service-role supabase client at
// the top of every POST request; pin env before import so the client
// can instantiate.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-anon-key');

const { handler } = await import('./index.ts');

const URL = 'http://localhost/functions/v1/mcp';

Deno.test('mcp: OPTIONS → 200', async () => {
  const res = await handler(new Request(URL, { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
});

Deno.test('mcp: PUT → 405 (POST or GET only)', async () => {
  const res = await handler(new Request(URL, { method: 'PUT' }));
  assertEquals(res.status, 405);
});

Deno.test({
  name: 'mcp: POST malformed JSON → -32700 parse error',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    }));
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.jsonrpc, '2.0');
    assertEquals(body.error?.code, -32700);
  },
});

Deno.test({
  name: 'mcp: POST initialize (no auth) → 200 with result',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    }));
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.jsonrpc, '2.0');
    assertEquals(body.id, 1);
    assertEquals(typeof body.result?.protocolVersion, 'string');
  },
});

Deno.test({
  name: 'mcp: POST tools/list without token → -32001 auth error',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }));
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.error?.code, -32001);
  },
});

// TODO: tools/call happy-path requires a valid rst_ token row in
// user_api_tokens — covered by mcp e2e probes once a real fixture
// exists. Out of scope for Tier 1a.
Deno.test.ignore('mcp: POST tools/call identify_species → 200', () => {});

// identify answers 400 without an observation_id; the tool used to send
// none and always failed. It must ask for a no-write cascade.
Deno.test({
  name: 'mcp: identify_species sends a cascade-only request for the token user',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { TOOLS } = await import('./index.ts');
    const tool = TOOLS.find((t) => t.name === 'identify_species')!;
    const sent: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      sent.push(await req.json());
      return new Response(JSON.stringify({ scientific_name: 'X' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      // deno-lint-ignore no-explicit-any
      const out = await tool.handler({ image_url: 'https://media.rastrum.org/x.jpg' }, { user_id: 'token-user' } as any);
      assertEquals((out as { scientific_name: string }).scientific_name, 'X');
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertEquals(sent[0].observation_id, 'cascade-only');
    assertEquals(sent[0].actor_user_id, 'token-user');
  },
});

Deno.test({
  name: 'mcp: an authenticated call sends the last_used_at PATCH',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const patches: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const u = new globalThis.URL(req.url);
      if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'GET') {
        return new Response(JSON.stringify([{ id: 'tok-9', user_id: 'token-user', scopes: ['identify'], expires_at: null }]),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'PATCH') {
        patches.push(u.search);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${req.method} ${u.href}`);
    };
    try {
      const res = await handler(new Request(URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer rst_testtoken' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }));
      assertEquals(res.status, 200);
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertEquals(patches.length, 1);
    assertEquals(patches[0].includes('id=eq.tok-9'), true);
  },
});

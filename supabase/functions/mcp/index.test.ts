import { assertEquals } from '@std/assert';

// The JSON-RPC dispatcher constructs a service-role supabase client at
// the top of every POST request; pin env before import so the client
// can instantiate.
Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-anon-key');

const { handler, TOOLS } = await import('./index.ts');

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

// ── submit_observation: real columns, failures reported ──

const SCHEMA = Deno.readTextFileSync(new globalThis.URL('../../../docs/specs/infra/supabase-schema.sql', import.meta.url));
function tableColumns(name: string): Set<string> {
  const cols = new Set<string>();
  const body = SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${name}\\s*\\(([\\s\\S]*?)\\n\\);`))?.[1] ?? '';
  for (const m of body.matchAll(/^\s+([a-z_][a-z0-9_]*)\s+[a-z]/gm)) cols.add(m[1]);
  for (const m of SCHEMA.matchAll(new RegExp(`ALTER TABLE (?:IF EXISTS )?public\\.${name}\\b([^;]*);`, 'g'))) {
    for (const c of m[1].matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z_][a-z0-9_]*)/g)) cols.add(c[1]);
  }
  return cols;
}

function fakeSupabase(
  fail: Record<string, string> = {},
  taxa: { data: { id: string } | null; error: { message: string } | null } = { data: null, error: null },
) {
  const inserts: Array<{ table: string; row: Record<string, unknown>; error: { message: string } | null }> = [];
  const known: Record<string, Set<string>> = {
    identifications: tableColumns('identifications'),
    media_files: tableColumns('media_files'),
  };
  const client = {
    from(table: string) {
      const lookup = {
        eq: () => lookup,
        limit: () => lookup,
        maybeSingle: () => Promise.resolve(taxa),
      };
      return {
        select: () => lookup,
        insert(row: Record<string, unknown>) {
          const unknown = known[table] ? Object.keys(row).filter((k) => !known[table].has(k)) : [];
          const error = unknown.length
            ? { code: 'PGRST204', message: `Could not find the '${unknown[0]}' column of '${table}' in the schema cache` }
            : fail[table] ? { message: fail[table] } : null;
          inserts.push({ table, row, error });
          const done = Promise.resolve({ data: null, error });
          return Object.assign(done, {
            select: () => ({ single: () => Promise.resolve({ data: { id: 'obs-1', observed_at: 't', created_at: 't' }, error: null }) }),
          });
        },
      };
    },
  };
  return { client, inserts };
}

const submit = TOOLS.find((t) => t.name === 'submit_observation')!;

Deno.test('mcp submit_observation: the identification uses real columns and is saved', async () => {
  assertEquals(tableColumns('identifications').has('scientific_name'), true);
  const { client, inserts } = fakeSupabase();
  const out = await submit.handler(
    { lat: 19.4, lng: -99.1, scientific_name: 'Quercus rugosa', photo_url: 'https://media.rastrum.org/x.jpg' },
    { supabase: client as never, user_id: 'u1' },
  ) as Record<string, unknown>;
  assertEquals(out.warnings, undefined);
  assertEquals(inserts.map((i) => [i.table, i.error]), [['observations', null], ['identifications', null], ['media_files', null]]);
  const id = inserts.find((i) => i.table === 'identifications')!;
  assertEquals(id.row.scientific_name, 'Quercus rugosa');
  assertEquals(id.row.source, 'human');
});

Deno.test('mcp submit_observation: a failed identification or photo is reported, not dropped', async () => {
  const { client } = fakeSupabase({ identifications: 'boom', media_files: 'nope' });
  const out = await submit.handler(
    { lat: 19.4, lng: -99.1, scientific_name: 'Quercus rugosa', photo_url: 'https://media.rastrum.org/x.jpg' },
    { supabase: client as never, user_id: 'u1' },
  ) as Record<string, unknown>;
  assertEquals(out.id, 'obs-1');
  assertEquals(out.warnings, ['identification not saved: boom', 'photo not attached: nope']);
});

Deno.test('mcp submit_observation: the taxon goes in with the observation', async () => {
  const { client, inserts } = fakeSupabase({}, { data: { id: 'taxon-1' }, error: null });
  await submit.handler(
    { lat: 19.4, lng: -99.1, scientific_name: 'Panthera onca' },
    { supabase: client as never, user_id: 'u1' },
  );
  assertEquals(inserts.find((i) => i.table === 'observations')!.row.primary_taxon_id, 'taxon-1');
});

Deno.test('mcp submit_observation: a failed taxon lookup writes nothing', async () => {
  const { client, inserts } = fakeSupabase({}, { data: null, error: { message: 'timeout' } });
  let threw = false;
  try {
    await submit.handler(
      { lat: 19.4, lng: -99.1, scientific_name: 'Panthera onca' },
      { supabase: client as never, user_id: 'u1' },
    );
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  assertEquals(inserts.length, 0);
});

// ── every tool is gated by a scope a user can choose ──
// A token holding every other scope must neither see nor run the tool, and
// the tool's own code must not be reached (any non-token fetch throws).
async function rpcWithScopes(scopes: string[], payload: Record<string, unknown>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new globalThis.URL(req.url);
    if (u.pathname === '/rest/v1/user_api_tokens' && req.method === 'GET') {
      return new Response(JSON.stringify([{ id: 'tok-s', user_id: 'token-user', scopes, expires_at: null }]),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/rest/v1/user_api_tokens') return new Response(null, { status: 204 });
    throw new Error(`tool code reached: ${req.method} ${u.pathname}`);
  };
  try {
    const res = await handler(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer rst_testtoken' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...payload }),
    }));
    const body = await res.json();
    await new Promise((r) => setTimeout(r, 10));
    return body;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

Deno.test('mcp: every tool names a scope a user can choose', async () => {
  const { TOKEN_SCOPES } = await import('../_shared/token-scopes.ts');
  for (const tool of TOOLS) {
    assertEquals((TOKEN_SCOPES as readonly string[]).includes(tool.scope), true, tool.name);
  }
});

for (const tool of TOOLS) {
  Deno.test({
    name: `mcp: ${tool.name} is hidden and refused without scope '${tool.scope}'`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const { TOKEN_SCOPES, RETIRED_SCOPES } = await import('../_shared/token-scopes.ts');
      const others = [...TOKEN_SCOPES, ...RETIRED_SCOPES].filter((s) => s !== tool.scope);
      const list = await rpcWithScopes(others, { method: 'tools/list' });
      const names = (list.result.tools as Array<{ name: string }>).map((t) => t.name);
      assertEquals(names.includes(tool.name), false);
      const call = await rpcWithScopes(others, { method: 'tools/call', params: { name: tool.name, arguments: {} } });
      assertEquals(call.error?.code, -32001);
      assertEquals(call.result, undefined);
    },
  });
}

Deno.test({
  name: 'mcp: a token with only the retired read_all scope sees no tool',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const list = await rpcWithScopes(['read_all'], { method: 'tools/list' });
    assertEquals(list.result.tools, []);
  },
});

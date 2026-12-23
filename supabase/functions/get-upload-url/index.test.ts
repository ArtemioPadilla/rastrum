/**
 * Handler-level smoke contract tests for /functions/v1/get-upload-url.
 *
 * Pinned by issue #1031 Tier 1a — these assert the *shape* of the contract
 * (method allowlist, auth requirement, body validation, traversal-resistant
 * key prefixes) without touching the real Cloudflare R2 or Supabase backend.
 *
 * Happy-path signing requires a real R2 + a real Supabase JWT; that flow is
 * skipped here and covered by the nightly smoke runs.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

function withEnv(): void {
  Deno.env.set('R2_ENDPOINT_URL', 'https://example.r2.cloudflarestorage.com');
  Deno.env.set('R2_ACCESS_KEY_ID', 'test');
  Deno.env.set('R2_SECRET_ACCESS_KEY', 'test');
  Deno.env.set('R2_BUCKET_NAME', 'test-bucket');
  Deno.env.set('R2_PUBLIC_URL', 'https://media.example.org');
  Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
  Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
}

Deno.test('get-upload-url: rejects GET with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('get-upload-url: OPTIONS preflight returns 204 with CORS', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
  assertEquals(res.headers.get('access-control-allow-origin'), '*');
});

Deno.test('get-upload-url: POST without auth returns 401', async () => {
  withEnv();
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'avatars/foo/bar.jpg', contentType: 'image/jpeg' }),
  }));
  assertEquals(res.status, 401);
});

Deno.test.ignore('get-upload-url: happy-path signs presigned R2 URL', async () => {
  // TODO: requires real R2 credentials + real Supabase JWT to validate end-to-end.
  // Covered by infra/smoke-model-assets.sh + nightly smoke.
});

// ── Handler harness: fetch stubbed, signing runs locally ───────────────────
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const MY_OBS = '11111111-1111-4111-8111-111111111111';
const THEIR_OBS = '44444444-4444-4444-8444-444444444444';
/** A folder other people's media rows use: a deleted account's old id. */
const KEPT = '66666666-6666-4666-8666-666666666666';
let folderCheckFails = false;

async function sign(body: Record<string, unknown>): Promise<{ status: number; signedHeaders: string | null }> {
  withEnv();
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/auth/v1/user') return ok({ id: ME, aud: 'authenticated' });
    if (url.pathname === '/rest/v1/rpc/media_folder_used_by_others') {
      if (folderCheckFails) return new Response(JSON.stringify({ message: 'down' }), { status: 500 });
      const b = await req.json() as { p_folder: string; p_user: string };
      return ok(b.p_user === ME && (b.p_folder === KEPT || b.p_folder === THEIR_OBS));
    }
    if (url.pathname === '/rest/v1/observations') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      // KEPT: the caller made an observation whose id is that old id.
      if (id === MY_OBS || id === KEPT) return ok([{ observer_id: ME }]);
      if (id === THEIR_OBS) return ok([{ observer_id: OTHER }]);
      return ok([]); // no row
    }
    if (url.pathname === '/rest/v1/users') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      if (id === ME) return ok([{ id: ME, username: 'ana_01' }]);
      return ok([]);
    }
    throw new Error(`unexpected fetch ${url.href}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer user-jwt' },
      body: JSON.stringify(body),
    }));
    const json = res.status === 200 ? await res.json() : null;
    return {
      status: res.status,
      signedHeaders: json ? new URL(json.uploadUrl).searchParams.get('X-Amz-SignedHeaders') : null,
    };
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test({ name: 'get-upload-url: signs content-type, and content-length when a size is sent', sanitizeOps: false, sanitizeResources: false }, async () => {
  const sized = await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType: 'image/jpeg', size: 1234 });
  assertEquals(sized.status, 200);
  assertEquals(sized.signedHeaders, 'content-length;content-type;host');
  // Installed clients that send no size are still served.
  const legacy = await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType: 'image/jpeg' });
  assertEquals(legacy.status, 200);
  assertEquals(legacy.signedHeaders, 'content-type;host');
});

Deno.test({ name: 'get-upload-url: refuses content types outside the media the app uploads', sanitizeOps: false, sanitizeResources: false }, async () => {
  for (const contentType of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    assertEquals((await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType })).status, 415, contentType);
  }
  assertEquals((await sign({ key: `og/${MY_OBS}.png`, contentType: 'image/jpeg' })).status, 415);
  assertEquals((await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType: 'image/jpeg', size: 999 * 1024 * 1024 })).status, 413);
});

Deno.test({ name: 'get-upload-url: og cards only for the caller\'s own observation and username', sanitizeOps: false, sanitizeResources: false }, async () => {
  assertEquals((await sign({ key: `og/${MY_OBS}.png`, contentType: 'image/png', size: 100 })).status, 200);
  assertEquals((await sign({ key: `og/${THEIR_OBS}.png`, contentType: 'image/png', size: 100 })).status, 403);
  assertEquals((await sign({ key: `og/55555555-5555-4555-8555-555555555555.png`, contentType: 'image/png' })).status, 403);
  assertEquals((await sign({ key: 'og/u/ana_01.png', contentType: 'image/png', size: 100 })).status, 200);
  assertEquals((await sign({ key: 'og/u/someone_else.png', contentType: 'image/png' })).status, 403);
  assertEquals((await sign({ key: 'og/index.html', contentType: 'image/png' })).status, 403);
  assertEquals((await sign({ key: `avatars/${OTHER}/x.png`, contentType: 'image/png' })).status, 403);
  assertEquals((await sign({ key: `avatars/${ME}/x.png`, contentType: 'image/png' })).status, 200);
});

Deno.test({ name: 'get-upload-url: a folder other people\'s photos use is refused, even as the caller\'s observation id', sanitizeOps: false, sanitizeResources: false }, async () => {
  // The caller owns an observation whose id is KEPT; before, that made the
  // folder theirs.
  assertEquals((await sign({ key: `observations/${KEPT}/kept.jpg`, contentType: 'image/jpeg', size: 10 })).status, 403);
  assertEquals((await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType: 'image/jpeg', size: 10 })).status, 200);
  assertEquals((await sign({ key: `observations/${ME}/a.jpg`, contentType: 'image/jpeg', size: 10 })).status, 200);
  folderCheckFails = true;
  try {
    assertEquals((await sign({ key: `observations/${MY_OBS}/a.jpg`, contentType: 'image/jpeg', size: 10 })).status, 500);
  } finally {
    folderCheckFails = false;
  }
});

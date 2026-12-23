/**
 * Contract smoke tests for delete-observation Edge Function.
 *
 * Auth model: requires a Supabase JWT (Authorization: Bearer …); the
 * function validates the JWT, looks up the observation, refuses unless
 * the caller is the observer. POST-only.
 *
 * These tests assert response-shape contracts without touching Supabase
 * or R2. Happy-path (real JWT + obs lookup + R2 delete) is skipped.
 */
import { assertEquals } from '@std/assert';
import { folderIsSomeoneElses, handler } from './index.ts';

// Stub env vars so the config preflight doesn't short-circuit to 500
// before we get to the contract checks we actually care about.
const STUB_ENV: Record<string, string> = {
  R2_ENDPOINT_URL: 'https://example.r2.cloudflarestorage.com',
  R2_ACCESS_KEY_ID: 'stub',
  R2_SECRET_ACCESS_KEY: 'stub',
  R2_BUCKET_NAME: 'stub-bucket',
  SUPABASE_URL: 'https://stub.supabase.co',
  SUPABASE_ANON_KEY: 'stub-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'stub-role',
};

function stubEnv(): void {
  for (const [k, v] of Object.entries(STUB_ENV)) Deno.env.set(k, v);
}

Deno.test('delete-observation: OPTIONS preflight returns 204', async () => {
  stubEnv();
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
});

Deno.test('delete-observation: rejects GET with 405', async () => {
  stubEnv();
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('delete-observation: rejects DELETE with 405', async () => {
  stubEnv();
  const res = await handler(new Request('http://localhost/', { method: 'DELETE' }));
  assertEquals(res.status, 405);
});

Deno.test('delete-observation: POST without Authorization → 401', async () => {
  stubEnv();
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ observation_id: 'x' }),
  }));
  assertEquals(res.status, 401);
});

// Happy-path delete (valid JWT + observation lookup + R2 delete) requires a
// real Supabase project and a real R2 bucket. TODO: integration test.
Deno.test.ignore('delete-observation: happy path deletes obs + R2 blobs', () => {});

function fakeDb(opts: { user?: boolean; usedByOthers?: boolean | 'error' }) {
  return {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: opts.user ? { id: 'u' } : null, error: null }) }) }) }),
    rpc: () => Promise.resolve(opts.usedByOthers === 'error'
      ? { data: null, error: { message: 'down' } }
      : { data: opts.usedByOthers ?? false, error: null }),
  } as unknown as Parameters<typeof folderIsSomeoneElses>[0];
}

Deno.test('delete-observation: a folder is someone else\'s if a user has that id or others\' photos use it', async () => {
  assertEquals(await folderIsSomeoneElses(fakeDb({ user: true }), 'x', 'me'), true);
  // The caller's observation id equals a deleted account's old id: its
  // kept photos are not the caller's to delete.
  assertEquals(await folderIsSomeoneElses(fakeDb({ usedByOthers: true }), 'x', 'me'), true);
  assertEquals(await folderIsSomeoneElses(fakeDb({}), 'x', 'me'), false);
  let threw = false;
  try { await folderIsSomeoneElses(fakeDb({ usedByOthers: 'error' }), 'x', 'me'); } catch { threw = true; }
  assertEquals(threw, true);
});

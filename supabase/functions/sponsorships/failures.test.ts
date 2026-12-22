/**
 * A failed write is never answered as done, against a stand-in for Supabase
 * Auth and PostgREST (supabase-js returns { error }, it does not throw):
 *
 *   - deleting a credential answers 204 only after its sponsorships are
 *     paused, it is marked revoked and its Vault secret is deleted;
 *   - revoking a sponsorship answers 204 only once it is revoked;
 *   - unpausing needs the pause history: an unreadable one is not "no pauses";
 *   - the heartbeat revokes an invalid credential only once its
 *     sponsorships are paused (a revoked one is not picked up again), and
 *     a run with a failed write is not a 200.
 */
import { assertEquals } from '@std/assert';

// ./index.ts reads its env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
Deno.env.set('SPONSORSHIPS_CRON_TOKEN', 'cron-token');
const { handler } = await import('./index.ts');

const ME = '22222222-2222-4222-8222-222222222222';
const CRED = '11111111-1111-4111-8111-111111111111';
const SPONS = '33333333-3333-4333-8333-333333333333';

type Reply = { status: number; body: unknown };
const ok = (body: unknown = null): Reply => ({ status: 200, body });
const fail: Reply = { status: 500, body: { code: 'XX000', message: 'boom' } };
// What PostgREST answers .single() with no row, and with more than one.
const NO_ROW = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows' };
const MANY_ROWS = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 2 rows' };

/** Routes keyed by "METHOD /path"; every request is recorded. */
function stub(routes: Record<string, Reply>) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    seen.push(key);
    if (u.origin === 'https://api.anthropic.com') return new Response('{}', { status: 401 });
    const r = u.pathname === '/auth/v1/user' ? ok({ id: ME, aud: 'authenticated', role: 'authenticated' }) : routes[key] ?? ok([]);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const call = (method: string, path: string) =>
  handler(new Request(`http://localhost/sponsorships${path}`, { method, headers: { authorization: 'Bearer user-jwt' } }));
const credRow = ok({ user_id: ME, vault_secret_id: 'vault-1' });

for (const [label, routes, code, vaultCalled] of [
  ['the revoke fails', { 'GET /rest/v1/sponsor_credentials': credRow, 'PATCH /rest/v1/sponsor_credentials': fail }, 'revoke_failed', false],
  ['the Vault delete fails', { 'GET /rest/v1/sponsor_credentials': credRow, 'POST /rest/v1/rpc/delete_vault_secret': fail }, 'vault_secret_delete_failed', true],
  ['pausing its sponsorships fails', { 'GET /rest/v1/sponsor_credentials': credRow, 'PATCH /rest/v1/sponsorships': fail }, 'pause_sponsorships_failed', false],
] as const) {
  Deno.test({ name: `sponsorships: DELETE /credentials/:id when ${label} → 500, not 204`, ...loose, fn: async () => {
    const s = stub(routes);
    try {
      const res = await call('DELETE', `/credentials/${CRED}`);
      assertEquals(res.status, 500);
      assertEquals((await res.json()).error, code);
      assertEquals(s.seen.includes('POST /rest/v1/rpc/delete_vault_secret'), vaultCalled);
      assertEquals(s.seen.includes('POST /rest/v1/admin_audit'), false);
    } finally {
      s.restore();
    }
  } });
}

Deno.test({ name: 'sponsorships: DELETE /credentials/:id when every step works → 204 and an audit row', ...loose, fn: async () => {
  const s = stub({ 'GET /rest/v1/sponsor_credentials': credRow });
  try {
    const res = await call('DELETE', `/credentials/${CRED}`);
    assertEquals(res.status, 204);
    assertEquals(s.seen.filter((k) => k !== 'GET /auth/v1/user'), [
      'GET /rest/v1/sponsor_credentials', 'PATCH /rest/v1/sponsorships', 'PATCH /rest/v1/sponsor_credentials',
      'POST /rest/v1/rpc/delete_vault_secret', 'POST /rest/v1/admin_audit',
    ]);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships: DELETE /sponsorships/:id when the revoke fails → 500, not 204', ...loose, fn: async () => {
  const s = stub({
    'GET /rest/v1/sponsorships': ok({ sponsor_id: ME, beneficiary_id: 'b-1' }),
    'PATCH /rest/v1/sponsorships': fail,
  });
  try {
    const res = await call('DELETE', `/sponsorships/${SPONS}`);
    assertEquals(res.status, 500);
    assertEquals((await res.json()).error, 'revoke_failed');
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships: unpause with an unreadable pause history → 500, nothing unpaused', ...loose, fn: async () => {
  const s = stub({
    'GET /rest/v1/sponsorships': ok({ sponsor_id: ME, beneficiary_id: 'b-1', status: 'paused' }),
    'GET /rest/v1/admin_audit': fail,
  });
  try {
    const res = await call('POST', `/sponsorships/${SPONS}/unpause`);
    assertEquals(res.status, 500);
    assertEquals((await res.json()).error, 'pause_history_read_failed');
    assertEquals(s.seen.includes('PATCH /rest/v1/sponsorships'), false);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships: a credential that does not exist is still a 404', ...loose, fn: async () => {
  const s = stub({ 'GET /rest/v1/sponsor_credentials': { status: 406, body: NO_ROW } });
  try {
    const res = await call('DELETE', `/credentials/${CRED}`);
    assertEquals(res.status, 404);
    await res.body?.cancel();
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships heartbeat: an invalid key whose sponsorships cannot be paused is not revoked, and the run is a 500', ...loose, fn: async () => {
  const s = stub({
    'GET /rest/v1/sponsor_credentials': ok([{ id: CRED, vault_secret_id: 'vault-1', kind: 'api_key' }]),
    'POST /rest/v1/rpc/read_vault_secret': ok('sk-ant-api03-' + 'x'.repeat(90)),
    'PATCH /rest/v1/sponsorships': fail,
  });
  try {
    const res = await handler(new Request('http://localhost/sponsorships/heartbeat', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    assertEquals(res.status, 500);
    const body = await res.json();
    assertEquals(body.write_failures, 1);
    assertEquals(s.seen.includes('PATCH /rest/v1/sponsor_credentials'), false);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships heartbeat: an invalid key is paused, then revoked, and the run is a 200', ...loose, fn: async () => {
  const s = stub({
    'GET /rest/v1/sponsor_credentials': ok([{ id: CRED, vault_secret_id: 'vault-1', kind: 'api_key' }]),
    'POST /rest/v1/rpc/read_vault_secret': ok('sk-ant-api03-' + 'x'.repeat(90)),
  });
  try {
    const res = await handler(new Request('http://localhost/sponsorships/heartbeat', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    assertEquals(res.status, 200);
    await res.body?.cancel();
    const writes = s.seen.filter((k) => k.startsWith('PATCH '));
    assertEquals(writes, ['PATCH /rest/v1/sponsorships', 'PATCH /rest/v1/sponsor_credentials']);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships: an id that is not a uuid is a 404, not a failure', ...loose, fn: async () => {
  const s = stub({ 'GET /rest/v1/sponsor_credentials': { status: 400, body: { code: '22P02', message: 'invalid input syntax for type uuid' } } });
  try {
    const res = await call('DELETE', `/credentials/${'0'.repeat(36)}`);
    assertEquals(res.status, 404);
    await res.body?.cancel();
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships: more than one matching row is a failed read, not a 404', ...loose, fn: async () => {
  const s = stub({ 'GET /rest/v1/sponsor_credentials': { status: 406, body: MANY_ROWS } });
  try {
    const res = await call('DELETE', `/credentials/${CRED}`);
    assertEquals(res.status, 500);
    assertEquals((await res.json()).error, 'credential_read_failed');
    assertEquals(s.seen.some((k) => k.startsWith('PATCH ')), false);
  } finally {
    s.restore();
  }
} });

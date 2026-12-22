/**
 * A failed write is never answered as done, against a stand-in for Supabase
 * Auth and PostgREST (supabase-js returns { error }, it does not throw):
 *
 *   - deleting a credential answers 204 only after its sponsorships are
 *     paused, it is marked revoked and its Vault secret is deleted;
 *   - revoking a sponsorship answers 204 only once it is revoked;
 *   - unpausing needs the pause history: an unreadable one is not "no pauses".
 */
import { assertEquals } from '@std/assert';

// ./index.ts reads its env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
const { handler } = await import('./index.ts');

const ME = '22222222-2222-4222-8222-222222222222';
const CRED = '11111111-1111-4111-8111-111111111111';
const SPONS = '33333333-3333-4333-8333-333333333333';

type Reply = { status: number; body: unknown };
const ok = (body: unknown = null): Reply => ({ status: 200, body });
const fail: Reply = { status: 500, body: { code: 'XX000', message: 'boom' } };

/** Routes keyed by "METHOD /path"; every request is recorded. */
function stub(routes: Record<string, Reply>) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    seen.push(key);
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
  const s = stub({ 'GET /rest/v1/sponsor_credentials': { status: 406, body: { code: 'PGRST116', message: 'no rows' } } });
  try {
    const res = await call('DELETE', `/credentials/${CRED}`);
    assertEquals(res.status, 404);
    await res.body?.cancel();
  } finally {
    s.restore();
  }
} });

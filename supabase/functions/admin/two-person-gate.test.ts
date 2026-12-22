/**
 * The two-person rule at the dispatcher, against a stand-in for Supabase
 * Auth and PostgREST. With enforce_two_person_irreversible on, an admin
 * cannot run an irreversible action directly, and a request cannot claim to
 * be the second leg of a proposal: only proposal.approve runs the inner
 * handler, and it does so without passing through here.
 */
import { assertEquals } from '@std/assert';

// ./index.ts and its auth helpers read the env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
const { handler } = await import('./index.ts');

const ENDPOINT = 'http://localhost/functions/v1/admin';
const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const ADMIN_JWT = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'admin-1', role: 'authenticated', exp: 4102444800 })}.sig`;

function stubSupabase(flagOn: boolean | 'error') {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    seen.push(u.pathname);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    switch (u.pathname) {
      case '/auth/v1/user': return reply(200, { id: 'admin-1', aud: 'authenticated', role: 'authenticated' });
      case '/rest/v1/user_roles': return reply(200, [{ role: 'admin', revoked_at: null, expires_at: null }]);
      case '/rest/v1/rpc/consume_rate_limit_token': return reply(200, [{ allowed: true, retry_after_seconds: 0, tokens_remaining: 10 }]);
      case '/rest/v1/app_feature_flags':
        if (flagOn === 'error') return reply(500, { code: 'XX000', message: 'boom' });
        return reply(200, flagOn ? { value: true } : null);
      default: return reply(200, null);
    }
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const MERGE = { keep_user_id: '11111111-1111-4111-8111-111111111111', discard_user_id: '22222222-2222-4222-8222-222222222222', confirmed_same_person: true };
const post = (payload: unknown) => new Request(ENDPOINT, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_JWT}` },
  body: JSON.stringify({ action: 'user.merge', reason: 'same person, two sign-ins', payload }),
});

for (const [label, payload] of [
  ['a direct merge', MERGE],
  ['a merge that claims to come from a proposal', { ...MERGE, _via_proposal: true }],
] as const) {
  Deno.test({ name: `admin two-person rule: flag on, ${label} → 403, the merge never runs`, ...loose, fn: async () => {
    const stub = stubSupabase(true);
    try {
      const res = await handler(post(payload));
      assertEquals(res.status, 403);
      assertEquals((await res.json()).code, 'direct_irreversible_call_forbidden');
      assertEquals(stub.seen.some((p) => p.includes('merge_user_accounts') || p === '/rest/v1/users'), false);
    } finally {
      stub.restore();
    }
  } });
}

Deno.test({ name: 'admin two-person rule: flag off, the gate lets the merge through', ...loose, fn: async () => {
  const stub = stubSupabase(false);
  try {
    const res = await handler(post(MERGE));
    await res.body?.cancel();
    assertEquals(res.status === 403, false);
    assertEquals(stub.seen.includes('/rest/v1/app_feature_flags'), true);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: 'admin two-person rule: an unreadable flag is not an off flag → 503, the merge never runs', ...loose, fn: async () => {
  const stub = stubSupabase('error');
  try {
    const res = await handler(post(MERGE));
    assertEquals(res.status, 503);
    await res.body?.cancel();
    assertEquals(stub.seen.some((p) => p.includes('merge_user_accounts') || p === '/rest/v1/users'), false);
  } finally {
    stub.restore();
  }
} });

Deno.test({ name: 'admin two-person rule: an unreadable flag does not block actions the gate does not cover', ...loose, fn: async () => {
  const stub = stubSupabase('error');
  try {
    const res = await handler(new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_JWT}` },
      body: JSON.stringify({ action: 'comment.unhide', reason: 'restoring a comment', payload: { comment_id: '33333333-3333-4333-8333-333333333333' } }),
    }));
    assertEquals(res.status === 503, false);
    await res.body?.cancel();
  } finally {
    stub.restore();
  }
} });

/**
 * Claude subscription tokens (kind oauth_token, sk-ant-oat…) are not
 * accepted for sponsoring: every way in answers 400
 * subscription_token_not_accepted before Vault or the provider is reached,
 * and stored ones are never tested, validated by the heartbeat or attached
 * to a new sponsorship. API keys are unchanged.
 */
import { assert, assertEquals } from '@std/assert';

// ./index.ts reads its env when imported: set it first.
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
Deno.env.set('SPONSORSHIPS_CRON_TOKEN', 'cron-token');
const { handler, isSubscriptionToken } = await import('./index.ts');

const ME = '22222222-2222-4222-8222-222222222222';
const CRED = '11111111-1111-4111-8111-111111111111';
const REQ = '44444444-4444-4444-8444-444444444444';
const SPONS = '33333333-3333-4333-8333-333333333333';
// Built at run time: fake values that only need the right prefix.
const OAT = ['sk', 'ant', 'oat01', 'fake'].join('-');
const API = ['sk', 'ant', 'api03', 'fake'].join('-');

type Reply = { status: number; body: unknown };
const ok = (body: unknown = null): Reply => ({ status: 200, body });

function stub(routes: Record<string, Reply>) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    seen.push(`${key}${u.search}`);
    if (u.origin === 'https://api.anthropic.com') return new Response('{}', { status: 200 });
    const r = u.pathname === '/auth/v1/user' ? ok({ id: ME, aud: 'authenticated', role: 'authenticated' }) : routes[key] ?? ok([]);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const post = (path: string, body: unknown) =>
  handler(new Request(`http://localhost/sponsorships${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

Deno.test('sponsorships: isSubscriptionToken', () => {
  assertEquals(isSubscriptionToken('oauth_token'), true);
  assertEquals(isSubscriptionToken('api_key', OAT), true);
  assertEquals(isSubscriptionToken(null, `  ${OAT}`), true);
  assertEquals(isSubscriptionToken('api_key', API), false);
  assertEquals(isSubscriptionToken('openai_api_key', 'sk-proj-x'), false);
});

const storedOauth = ok({ user_id: ME, vault_secret_id: 'vault-1', label: 'old', endpoint: null, kind: 'oauth_token', provider: 'anthropic', revoked_at: null, preferred_model: 'claude-haiku-4-5' });

for (const [label, path, body, routes] of [
  ['adding one by its prefix', '/credentials', { label: 'mine', secret: OAT }, {}],
  ['adding one as kind oauth_token', '/credentials', { label: 'mine', secret: API, kind: 'oauth_token' }, {}],
  ['adding one while claiming api_key', '/credentials', { label: 'mine', secret: OAT, kind: 'api_key' }, {}],
  ['testing an unsaved one', '/credentials/validate', { secret: OAT }, {}],
  ['rotating a credential to one', `/credentials/${CRED}/rotate`, { secret: OAT }, { 'GET /rest/v1/sponsor_credentials': storedOauth }],
  ['testing a stored one', `/credentials/${CRED}/test`, {}, { 'GET /rest/v1/sponsor_credentials': storedOauth }],
  ['sponsoring someone with a stored one', '/sponsorships', { beneficiary_username: 'friend', credential_id: CRED }, {
    'GET /rest/v1/users': ok({ id: 'b-1' }),
    'GET /rest/v1/sponsor_credentials': storedOauth,
  }],
  ['resuming a sponsorship on a stored one', `/sponsorships/${SPONS}/unpause`, {}, {
    'GET /rest/v1/sponsorships': ok({ sponsor_id: ME, beneficiary_id: 'b-1', status: 'paused', credential_id: CRED }),
    'GET /rest/v1/sponsor_credentials': storedOauth,
  }],
  ['approving a request with a stored one', `/requests/${REQ}/approve`, { credential_id: CRED }, {
    'GET /rest/v1/sponsorship_requests': ok({ requester_id: 'b-1', target_sponsor_id: ME, status: 'pending' }),
    'GET /rest/v1/sponsor_credentials': storedOauth,
  }],
] as const) {
  Deno.test({ name: `sponsorships: ${label} → 400 subscription_token_not_accepted, nothing stored or called`, ...loose, fn: async () => {
    const s = stub(routes as Record<string, Reply>);
    try {
      const res = await post(path, body);
      assertEquals(res.status, 400);
      const out = await res.json();
      assertEquals(out.error, 'subscription_token_not_accepted');
      assert(String(out.hint).includes('API key'));
      for (const k of s.seen) {
        assert(!k.startsWith('POST /rest/v1/rpc/create_vault_secret'), k);
        assert(!k.startsWith('POST /rest/v1/sponsorships'), k);
        assert(!k.startsWith('PATCH '), k);
        assert(!k.startsWith('POST /v1/messages'), k);
      }
    } finally {
      s.restore();
    }
  } });
}

Deno.test({ name: 'sponsorships: an API key is still added', ...loose, fn: async () => {
  const s = stub({
    'POST /rest/v1/rpc/create_vault_secret': ok('vault-new'),
    'POST /rest/v1/sponsor_credentials': { status: 201, body: { id: CRED } },
  });
  try {
    const res = await post('/credentials', { label: 'mine', secret: API });
    assert(res.status === 200 || res.status === 201, String(res.status));
    await res.body?.cancel();
    assert(s.seen.some((k) => k.startsWith('POST /rest/v1/rpc/create_vault_secret')));
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'sponsorships heartbeat: only API keys are re-validated', ...loose, fn: async () => {
  const s = stub({});
  try {
    const res = await handler(new Request('http://localhost/sponsorships/heartbeat', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    await res.body?.cancel();
    const read = s.seen.find((k) => k.startsWith('GET /rest/v1/sponsor_credentials'))!;
    const q = new URLSearchParams(read.split('?')[1]);
    assertEquals(q.get('kind'), 'eq.api_key');
  } finally {
    s.restore();
  }
} });

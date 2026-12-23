/**
 * identify's write gate, driven through the real handler against faked
 * Supabase (auth + PostgREST) and Anthropic. Asserts the artefact: whether
 * upsert_primary_identification was called.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';
import { GUEST_LIMIT_PER_HOUR } from './anon-limit-policy.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

const SB = 'http://supabase.test';
const SERVICE_KEY = 'service-role-key-for-tests';
const OBS = '22222222-2222-2222-2222-222222222222';
const OWNER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const INTRUDER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const JWT = { owner: 'jwt-owner', intruder: 'jwt-intruder' } as const;

interface World {
  /** observer_id of OBS, or undefined when the row does not exist. */
  observer?: string;
  /** The caller's IP is already over the guest limit. */
  overGuestLimit?: boolean;
  /** upsert_primary_identification answers with an error. */
  failWrite?: boolean;
}

interface Trace {
  rpcs: string[];
  lookups: number;
  providerCalls: number;
  imageFetches: number;
  /** Reads of the guest rate-limit table. */
  rateLimitChecks: number;
  status: number;
  body: Record<string, unknown>;
}

const CLAUDE_OK = {
  content: [{
    type: 'text',
    text: JSON.stringify({ scientific_name: 'Quercus rugosa', kingdom: 'Plantae', family: 'Fagaceae', confidence: 0.92 }),
  }],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function call(
  world: World,
  opts: { bearer?: string; observationId?: string; actor?: string; imageUrl?: string },
): Promise<Trace> {
  const t: Trace = { rpcs: [], lookups: 0, providerCalls: 0, imageFetches: 0, rateLimitChecks: 0, status: 0, body: {} };
  const saved = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'R2_PUBLIC_URL'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('SUPABASE_URL', SB);
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
  // The test media host: identify fetches image_url only from media hosts.
  Deno.env.set('R2_PUBLIC_URL', 'https://images.test');
  const sink: ErrorSinkClient = { from: () => ({ insert: () => Promise.resolve({ error: null }) }) };
  setErrorSinkClientForTests(sink);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.origin === 'https://api.anthropic.com') { t.providerCalls++; return json(CLAUDE_OK); }
    if (url.origin === 'https://images.test') {
      t.imageFetches++;
      if (url.pathname === '/missing.jpg') return new Response('not found: secret detail', { status: 404 });
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]));
    }
    if (url.href.startsWith(`${SB}/auth/v1/user`)) {
      const auth = req.headers.get('authorization') ?? '';
      if (auth === `Bearer ${JWT.owner}`) return json({ id: OWNER, aud: 'authenticated' });
      if (auth === `Bearer ${JWT.intruder}`) return json({ id: INTRUDER, aud: 'authenticated' });
      return json({ msg: 'invalid JWT' }, 401);
    }
    if (url.pathname === '/rest/v1/observations') {
      t.lookups++;
      return json(world.observer === undefined ? [] : [{ observer_id: world.observer }]);
    }
    if (url.pathname === '/rest/v1/anon_rate_limit') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        t.rateLimitChecks++;
        const n = world.overGuestLimit ? GUEST_LIMIT_PER_HOUR : 0;
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'content-range': `*/${n}` } });
      }
      return new Response(null, { status: 201 });
    }
    if (url.pathname === '/rest/v1/taxa') return json([{ id: 'taxon-1' }], 201);
    if (url.pathname.startsWith('/rest/v1/rpc/')) {
      const rpc = url.pathname.slice('/rest/v1/rpc/'.length);
      t.rpcs.push(rpc);
      if (world.failWrite && rpc === WRITE) return json({ code: 'XX000', message: 'boom' }, 500);
      return json(null);
    }
    if (url.pathname === '/functions/v1/enrich-taxon') return json({ ok: true });
    throw new Error(`unexpected fetch ${req.method} ${url.href}`);
  };
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
    const res = await handler(new Request('http://localhost/functions/v1/identify', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        observation_id: opts.observationId ?? OBS,
        ...(opts.imageUrl ? { image_url: opts.imageUrl } : { image_data: 'data:image/jpeg;base64,/9j/4AAQ' }),
        force_provider: 'claude_haiku',
        client_keys: { anthropic: 'sk-ant-api03-test' },
        ...(opts.actor ? { actor_user_id: opts.actor } : {}),
      }),
    }));
    t.status = res.status;
    t.body = await res.json();
    // let the fire-and-forget enrich-taxon dispatch settle inside the fake
    await new Promise((r) => setTimeout(r, 0));
    return t;
  } finally {
    globalThis.fetch = originalFetch;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const WRITE = 'upsert_primary_identification';

Deno.test('identify write gate: the owner\'s JWT writes', async () => {
  const t = await call({ observer: OWNER }, { bearer: JWT.owner });
  assertEquals(t.status, 200);
  assertEquals(t.body.scientific_name, 'Quercus rugosa');
  assertEquals(t.rpcs.includes(WRITE), true);
});

Deno.test('identify write gate: another user gets 403, no provider call, no write', async () => {
  const t = await call({ observer: OWNER }, { bearer: JWT.intruder });
  assertEquals(t.status, 403);
  assertEquals(t.body, { error: 'forbidden', reason: 'not_owner' });
  assertEquals(t.providerCalls, 0);
  assertEquals(t.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: anonymous caller with a real id gets 403 and no write', async () => {
  const t = await call({ observer: OWNER }, {});
  assertEquals(t.status, 403);
  assertEquals(t.body.reason, 'unauthenticated');
  assertEquals(t.lookups, 0);
  assertEquals(t.providerCalls, 0);
  assertEquals(t.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: an invalid JWT counts as anonymous', async () => {
  const t = await call({ observer: OWNER }, { bearer: 'forged' });
  assertEquals(t.status, 403);
  assertEquals(t.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: retry-unidentified (service key, no actor) writes', async () => {
  const t = await call({ observer: OWNER }, { bearer: SERVICE_KEY });
  assertEquals(t.status, 200);
  assertEquals(t.rpcs.includes(WRITE), true);
});

Deno.test('identify write gate: api acting for the owner writes; for another user, 403', async () => {
  const ok = await call({ observer: OWNER }, { bearer: SERVICE_KEY, actor: OWNER });
  assertEquals(ok.status, 200);
  assertEquals(ok.rpcs.includes(WRITE), true);
  const denied = await call({ observer: OWNER }, { bearer: SERVICE_KEY, actor: INTRUDER });
  assertEquals(denied.status, 403);
  assertEquals(denied.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: a non-service caller cannot borrow actor_user_id', async () => {
  const t = await call({ observer: OWNER }, { bearer: JWT.intruder, actor: OWNER });
  assertEquals(t.status, 403);
  assertEquals(t.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: cascade-only is unchanged (result, no lookup, no write)', async () => {
  for (const bearer of [undefined, JWT.intruder, SERVICE_KEY]) {
    const t = await call({ observer: OWNER }, { bearer, observationId: 'cascade-only' });
    assertEquals(t.status, 200);
    assertEquals(t.body.scientific_name, 'Quercus rugosa');
    assertEquals(t.lookups, 0);
    assertEquals(t.rpcs.includes(WRITE), false);
  }
});

Deno.test('identify write gate: missing observation row returns the result without a write', async () => {
  const t = await call({}, { bearer: JWT.owner });
  assertEquals(t.status, 200);
  assertEquals(t.body.scientific_name, 'Quercus rugosa');
  assertEquals(t.rpcs.includes(WRITE), false);
});

Deno.test('identify write gate: a denied caller never makes the server fetch image_url', async () => {
  const t = await call({ observer: OWNER }, { bearer: JWT.intruder, imageUrl: 'https://images.test/huge.jpg' });
  assertEquals(t.status, 403);
  assertEquals(t.imageFetches, 0);
  const ok = await call({ observer: OWNER }, { bearer: JWT.owner, imageUrl: 'https://images.test/ok.jpg' });
  assertEquals(ok.status, 200);
  assertEquals(ok.imageFetches, 1);
});

Deno.test('identify write gate: a non-UUID observation_id is a 400 before any lookup', async () => {
  for (const id of ['abc', '123', "1' OR '1'='1"]) {
    const t = await call({ observer: OWNER }, { bearer: JWT.owner, observationId: id });
    assertEquals(t.status, 400);
    assertEquals(t.body.error, 'invalid_observation_id');
    assertEquals(t.lookups, 0);
  }
});

Deno.test('identify write gate: the response says whether the result was saved', async () => {
  const saved = await call({ observer: OWNER }, { bearer: JWT.owner });
  assertEquals(saved.body.persisted, true);
  const skipped = await call({}, { bearer: JWT.owner });
  assertEquals(skipped.body.persisted, false);
  assertEquals(skipped.body.persist_skipped_reason, 'observation_not_found');
  const cascade = await call({ observer: OWNER }, { bearer: JWT.owner, observationId: 'cascade-only' });
  assertEquals('persisted' in cascade.body, false);
});

Deno.test('identify write gate: a write that fails is reported as not saved', async () => {
  const t = await call({ observer: OWNER, failWrite: true }, { bearer: JWT.owner });
  assertEquals(t.status, 200);
  assertEquals(t.rpcs.includes(WRITE), true);
  assertEquals(t.body.persisted, false);
  assertEquals(t.body.persist_skipped_reason, 'write_failed');
});

Deno.test('identify guest limit: applies to every caller that is not a verified user or the service caller', async () => {
  // A verified user and the service caller are not counted.
  assertEquals((await call({ observer: OWNER }, { bearer: JWT.owner })).rateLimitChecks, 0);
  assertEquals((await call({ observer: OWNER }, { bearer: SERVICE_KEY })).rateLimitChecks, 0);
  // No header, the anon key supabase-js sends for guests, or a bad token: counted.
  for (const bearer of [undefined, 'publishable-anon-key-placeholder', 'not-a-real-jwt']) {
    const t = await call({ observer: OWNER }, { bearer, observationId: 'cascade-only' });
    assertEquals(t.rateLimitChecks, 1, String(bearer));
    assertEquals(t.status, 200, String(bearer));
  }
});

Deno.test('identify guest limit: over the limit is a 429 before any provider call, also with a bad token', async () => {
  for (const bearer of [undefined, 'not-a-real-jwt']) {
    const t = await call({ observer: OWNER, overGuestLimit: true }, { bearer, observationId: 'cascade-only' });
    assertEquals(t.status, 429, String(bearer));
    assertEquals(t.body.error, 'rate_limited');
    assertEquals(t.providerCalls, 0);
  }
  // A verified user is not limited by the guest counter.
  const user = await call({ observer: OWNER, overGuestLimit: true }, { bearer: JWT.owner });
  assertEquals(user.status, 200);
});

Deno.test('identify image_url: only media hosts are fetched; the remote status never reaches the caller', async () => {
  const foreign = await call({ observer: OWNER }, { bearer: JWT.owner, imageUrl: 'https://elsewhere.test/x.jpg' });
  assertEquals(foreign.status, 422);
  assertEquals(foreign.body.error, 'image_unreadable');
  assertEquals(foreign.imageFetches, 0);
  assertEquals(foreign.providerCalls, 0);
  const missing = await call({ observer: OWNER }, { bearer: JWT.owner, imageUrl: 'https://images.test/missing.jpg' });
  assertEquals(missing.status, 422);
  assertEquals(String(missing.body.hint).includes('404'), false);
});

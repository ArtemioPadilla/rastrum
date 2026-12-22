import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler } from './index.ts';
import { signUnsubscribeToken } from '../_shared/unsubscribe-token.ts';

const UID = '22222222-2222-4222-8222-222222222222';
const SB = 'https://example.supabase.co';

function post(body: unknown): Request {
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function withEnv<T>(env: Record<string, string | undefined>, fn: (updates: string[]) => Promise<T>): Promise<T> {
  const keys = ['UNSUBSCRIBE_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const saved = keys.map((k) => [k, Deno.env.get(k)] as const);
  for (const k of keys) {
    const v = env[k];
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  const updates: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname === '/rest/v1/users' && req.method === 'GET') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      return new Response(JSON.stringify(id === UID ? [{ notification_prefs: { push: { streak_reminder: false }, email: { badge_unlock: true } } }] : []), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/rest/v1/users' && req.method === 'PATCH') {
      updates.push(`${url.searchParams.get('id')} ${await req.text()}`);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${req.method} ${url.href}`);
  };
  try {
    return await fn(updates);
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const CONFIGURED = { UNSUBSCRIBE_SECRET: 's3cret', SUPABASE_URL: SB, SUPABASE_SERVICE_ROLE_KEY: 'svc' };

Deno.test('email-unsubscribe: GET only redirects to the confirm page, changing nothing', async () => {
  await withEnv(CONFIGURED, async (updates) => {
    const res = await handler(new Request(`http://localhost/?uid=${UID}&token=abc&lang=es`));
    assertEquals(res.status, 302);
    assertEquals(res.headers.get('location'), `https://rastrum.org/es/cancelar-suscripcion/?uid=${UID}&token=abc`);
    const en = await handler(new Request('http://localhost/'));
    assertEquals(en.headers.get('location'), 'https://rastrum.org/en/unsubscribe/');
    assertEquals(updates, []);
  });
});

Deno.test('email-unsubscribe: OPTIONS preflight', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 204);
  assertEquals(res.headers.get('access-control-allow-origin'), '*');
});

Deno.test('email-unsubscribe: a valid token turns the digest off for that user only', async () => {
  await withEnv(CONFIGURED, async (updates) => {
    const token = await signUnsubscribeToken(UID, 's3cret');
    const res = await handler(post({ uid: UID, token }));
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { ok: true });
    // Only the weekly-digest toggle turns off; other preferences are kept.
    assertEquals(updates, [`eq.${UID} {"notification_prefs":{"push":{"streak_reminder":false},"email":{"badge_unlock":true,"weekly_digest":false}}}`]);
  });
});

Deno.test('email-unsubscribe: a bad or foreign token changes nothing (403)', async () => {
  await withEnv(CONFIGURED, async (updates) => {
    const other = await signUnsubscribeToken('33333333-3333-4333-8333-333333333333', 's3cret');
    const wrongKey = await signUnsubscribeToken(UID, 'not-the-secret');
    for (const token of [other, wrongKey, 'f'.repeat(64)]) {
      assertEquals((await handler(post({ uid: UID, token }))).status, 403);
    }
    assertEquals(updates, []);
  });
});

Deno.test('email-unsubscribe: malformed requests are 400', async () => {
  await withEnv(CONFIGURED, async (updates) => {
    for (const body of ['not json', {}, { uid: UID }, { token: 'x' }, { uid: 1, token: 2 }]) {
      assertEquals((await handler(post(body))).status, 400);
    }
    assertEquals(updates, []);
  });
});

Deno.test('email-unsubscribe: fails closed without UNSUBSCRIBE_SECRET (503)', async () => {
  await withEnv({ ...CONFIGURED, UNSUBSCRIBE_SECRET: undefined }, async (updates) => {
    const token = await signUnsubscribeToken(UID, 's3cret');
    const res = await handler(post({ uid: UID, token }));
    assertEquals(res.status, 503);
    assertEquals(updates, []);
  });
});

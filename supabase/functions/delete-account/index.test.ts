/**
 * delete-account against a stand-in for Supabase Auth and PostgREST, with R2
 * and the auth admin API replaced (setDrainOpsForTests). Nothing here talks
 * to a real project.
 *
 *   - only the signed-in caller is ever deleted: an id in the body is ignored;
 *   - a session that signed in longer ago than the window (even when the
 *     account signed in elsewhere just now), or a username that is not
 *     theirs, is refused before the database is touched;
 *   - the last admin is refused with what to do;
 *   - after the database step the queue for this deletion is drained, the
 *     auth account last; a drain that fails still answers deleted (pending);
 *   - a retry after the database step finishes what is left;
 *   - rate-limited per account.
 */
import { assert, assertEquals } from '@std/assert';

Deno.env.set('SUPABASE_URL', 'http://pg.test');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
const { handler, setDrainOpsForTests, sessionSignedInAt, signedInRecently, REAUTH_WINDOW_MS } = await import('./index.ts');

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BATCH = '33333333-3333-4333-8333-333333333333';
const recent = () => new Date(Date.now() - 60_000).toISOString();
const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** A stand-in token whose session signed in at `at` (no amr when null). */
function tokenSignedInAt(at: string | null): string {
  const claims = at === null ? { sub: ME } : { sub: ME, amr: [{ method: 'otp', timestamp: Math.floor(Date.parse(at) / 1000) }] };
  return [b64url('{"alg":"none"}'), b64url(JSON.stringify(claims)), 'sig'].join('.');
}

type World = {
  /** When the requesting session signed in (the account itself always signed in just now). */
  lastSignIn?: string | null;
  profile?: { username: string } | null;
  allowed?: boolean;
  rlFails?: boolean;
  deleteError?: string;
  queue?: Array<{ id: number; batch: string; kind: string; value: string; attempts: number }>;
  failKeys?: boolean;
  failAuth?: boolean;
};

async function run(w: World, body: unknown, opts: { method?: string; auth?: boolean } = {}) {
  const calls: string[] = [];
  const rpcBodies: Record<string, unknown>[] = [];
  const removed: string[] = [];
  const queue = [...(w.queue ?? [])];
  const real = globalThis.fetch;
  const reply = (b: unknown, status = 200) =>
    new Response(b === null ? null : JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new globalThis.URL(req.url);
    const key = `${req.method} ${u.pathname}`;
    calls.push(`${key}${u.search}`);
    if (u.pathname === '/auth/v1/user') {
      return reply({ id: ME, aud: 'authenticated', role: 'authenticated', last_sign_in_at: recent() });
    }
    if (key === 'POST /rest/v1/rpc/consume_rate_limit_token') {
      if (w.rlFails) return reply({ message: 'down' }, 500);
      return reply([{ allowed: w.allowed ?? true, retry_after_seconds: 90, tokens_remaining: 1 }]);
    }
    if (key === 'GET /rest/v1/users') return reply(w.profile === null ? [] : [w.profile ?? { username: 'me_name' }]);
    if (key === 'POST /rest/v1/rpc/delete_account') {
      rpcBodies.push(await req.json());
      if (w.deleteError) return reply({ code: 'P0001', message: w.deleteError }, 400);
      return reply({ status: 'deleted', batch: BATCH, mode: 'delete' });
    }
    if (key === 'GET /rest/v1/account_deletion_queue') {
      if (u.searchParams.get('kind') === 'eq.auth_user') {
        const row = queue.find((r) => r.kind === 'auth_user' && `eq.${r.value}` === u.searchParams.get('value'));
        return reply(row ? [{ batch: row.batch }] : []);
      }
      return reply(queue.filter((r) => `eq.${r.batch}` === (u.searchParams.get('batch') ?? `eq.${r.batch}`)));
    }
    if (key === 'HEAD /rest/v1/account_deletion_queue') {
      const batch = (u.searchParams.get('batch') ?? '').replace('eq.', '');
      const left = queue.filter((r) => r.batch === batch && r.kind !== 'auth_user' && !removed.includes(`eq.${r.id}`)).length;
      return new Response(null, { status: 200, headers: { 'content-range': `*/${left}` } });
    }
    if (key === 'DELETE /rest/v1/account_deletion_queue') {
      removed.push(u.searchParams.get('id') ?? '');
      return reply(null, 204);
    }
    if (key === 'PATCH /rest/v1/account_deletion_queue') return reply(null, 204);
    throw new Error(`unexpected ${key}`);
  }) as typeof fetch;
  const deleted: string[] = [];
  setDrainOpsForTests(() => ({
    deleteKeys(keys) {
      if (w.failKeys) return Promise.reject(new Error('r2 down'));
      deleted.push(...keys);
      return Promise.resolve();
    },
    deleteStorageKeys(keys) {
      deleted.push(...keys.map((k) => `storage:${k}`));
      return Promise.resolve();
    },
    deleteAuthUser(id) {
      if (w.failAuth) return Promise.reject(new Error('auth down'));
      deleted.push(`auth:${id}`);
      return Promise.resolve();
    },
    forgetActor() {
      return Promise.resolve();
    },
    copyObject: () => Promise.resolve('copied' as const),
    pointMediaAt: () => Promise.resolve('moved' as const),
    stillReferenced: () => Promise.resolve(false),
    enqueue: () => Promise.resolve(),
  }));
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.auth !== false) headers.authorization = `Bearer ${tokenSignedInAt(w.lastSignIn === undefined ? recent() : w.lastSignIn)}`;
    const res = await handler(new Request('http://localhost/functions/v1/delete-account', {
      method: opts.method ?? 'POST', headers, body: opts.method === 'GET' ? undefined : JSON.stringify(body),
    }));
    const out = await res.json().catch(() => null);
    return { status: res.status, body: out, calls, rpcBodies, removed, deleted };
  } finally {
    globalThis.fetch = real;
  }
}

const QUEUE = [
  { id: 1, batch: BATCH, kind: 'r2_object', value: `avatars/${ME}/a.jpg`, attempts: 0 },
  { id: 4, batch: BATCH, kind: 'storage_object', value: `observations/${ME}/s.jpg`, attempts: 0 },
  { id: 2, batch: BATCH, kind: 'auth_user', value: ME, attempts: 0 },
  { id: 3, batch: BATCH, kind: 'r2_object', value: `og/${OTHER}.png`, attempts: 0 },
];
const loose = { sanitizeOps: false, sanitizeResources: false };
const ok = { mode: 'delete', username: 'me_name' };

Deno.test({ name: 'delete-account: deletes the signed-in caller, drains the queue, auth account last', ...loose, fn: async () => {
  const r = await run({ queue: QUEUE }, ok);
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: 'deleted', mode: 'delete', pending: false });
  assertEquals(r.rpcBodies, [{ p_user_id: ME, p_mode: 'delete' }]);
  assertEquals(r.deleted, [`avatars/${ME}/a.jpg`, `storage:observations/${ME}/s.jpg`, `og/${OTHER}.png`, `auth:${ME}`]);
  assertEquals(r.removed.sort(), ['eq.1', 'eq.2', 'eq.3', 'eq.4']);
} });

Deno.test({ name: 'delete-account: an id in the body is ignored, only the caller is deleted', ...loose, fn: async () => {
  const r = await run({ queue: [] }, { ...ok, user_id: OTHER, p_user_id: OTHER });
  assertEquals(r.status, 200);
  assertEquals(r.rpcBodies, [{ p_user_id: ME, p_mode: 'delete' }]);
} });

for (const [label, world, body, status, error] of [
  ['an old session, though the account signed in elsewhere just now', { lastSignIn: new Date(Date.now() - REAUTH_WINDOW_MS - 60_000).toISOString() }, ok, 401, 'reauth_required'],
  ['a token without a sign-in time', { lastSignIn: null }, ok, 401, 'reauth_required'],
  ['a username that is not theirs', {}, { mode: 'delete', username: 'someone_else' }, 400, 'username_mismatch'],
  ['the username in another case', {}, { mode: 'delete', username: 'ME_NAME' }, 400, 'username_mismatch'],
  ['an unknown mode', {}, { mode: 'everything', username: 'me_name' }, 400, 'invalid_mode'],
  ['no username', {}, { mode: 'anonymous' }, 400, 'username_required'],
  ['too many tries', { allowed: false }, ok, 429, 'rate_limited'],
  ['the rate limit cannot be read', { rlFails: true }, ok, 503, 'rate_limit_unavailable'],
] as const) {
  Deno.test({ name: `delete-account: ${label} → ${status} ${error}, nothing deleted`, ...loose, fn: async () => {
    const r = await run(world as World, body);
    assertEquals(r.status, status);
    assertEquals(r.body.error, error);
    assertEquals(r.rpcBodies, []);
    assertEquals(r.deleted, []);
  } });
}

Deno.test({ name: 'delete-account: a profile without a username is told to set one, nothing deleted', ...loose, fn: async () => {
  const r = await run({ profile: { username: null as unknown as string } }, ok);
  assertEquals(r.status, 409);
  assertEquals(r.body.error, 'username_missing');
  assertEquals(r.rpcBodies, []);
} });

Deno.test({ name: 'delete-account: no profile and nothing queued → 404, not "deleted"', ...loose, fn: async () => {
  const r = await run({ profile: null, queue: [] }, ok);
  assertEquals(r.status, 404);
  assertEquals(r.body.error, 'nothing_to_delete');
} });

Deno.test({ name: 'delete-account: no session → 401; GET → 405', ...loose, fn: async () => {
  assertEquals((await run({}, ok, { auth: false })).status, 401);
  assertEquals((await run({}, null, { method: 'GET' })).status, 405);
} });

Deno.test({ name: 'delete-account: the last admin is told what to do', ...loose, fn: async () => {
  const r = await run({ deleteError: 'last_admin' }, ok);
  assertEquals(r.status, 409);
  assertEquals(r.body.error, 'last_admin');
  assert(String(r.body.hint).includes('admin role'));
  assertEquals(r.deleted, []);
} });

Deno.test({ name: 'delete-account: the database step failing → 500, nothing drained', ...loose, fn: async () => {
  const r = await run({ deleteError: 'boom', queue: QUEUE }, ok);
  assertEquals(r.status, 500);
  assertEquals(r.deleted, []);
} });

Deno.test({ name: 'delete-account: R2 failing → still deleted (pending), auth account kept for the retry', ...loose, fn: async () => {
  const r = await run({ queue: QUEUE, failKeys: true }, ok);
  assertEquals(r.status, 200);
  assertEquals(r.body.pending, true);
  // Storage went; R2 did not, so the auth account waits.
  assertEquals(r.deleted, [`storage:observations/${ME}/s.jpg`]);
  assertEquals(r.removed, ['eq.4']);
} });

Deno.test({ name: 'delete-account: a retry after the database step drains what is left', ...loose, fn: async () => {
  const r = await run({ profile: null, queue: QUEUE }, { mode: 'delete', username: 'anything' });
  assertEquals(r.status, 200);
  assertEquals(r.rpcBodies, []);
  assertEquals(r.deleted.at(-1), `auth:${ME}`);
} });

Deno.test({ name: 'delete-account: a retry with an old session still finishes, deleting nothing more', ...loose, fn: async () => {
  const old = new Date(Date.now() - REAUTH_WINDOW_MS - 60_000).toISOString();
  const r = await run({ profile: null, queue: QUEUE, lastSignIn: old }, { mode: 'delete', username: 'anything' });
  assertEquals(r.status, 200);
  assertEquals(r.rpcBodies, []);
  assertEquals(r.deleted.at(-1), `auth:${ME}`);
} });

Deno.test('delete-account: signedInRecently', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  assertEquals(signedInRecently(Date.parse('2026-12-22T11:55:00Z'), now), true);
  assertEquals(signedInRecently(Date.parse('2026-12-22T11:49:00Z'), now), false);
  assertEquals(signedInRecently(Date.parse('2026-12-22T12:30:00Z'), now), false);
  assertEquals(signedInRecently(null, now), false);
  assertEquals(signedInRecently(NaN, now), false);
});

Deno.test('delete-account: sessionSignedInAt reads the latest amr time, nothing else', () => {
  assertEquals(sessionSignedInAt(tokenSignedInAt('2026-12-22T11:55:00Z')), Date.parse('2026-12-22T11:55:00Z'));
  assertEquals(sessionSignedInAt(tokenSignedInAt(null)), null);
  const two = [b64url('{}'), b64url(JSON.stringify({ amr: [{ method: 'otp', timestamp: 100 }, { method: 'mfa', timestamp: 200 }] })), 's'].join('.');
  assertEquals(sessionSignedInAt(two), 200_000);
  assertEquals(sessionSignedInAt('not-a-token'), null);
  assertEquals(sessionSignedInAt('a.%%%.c'), null);
});

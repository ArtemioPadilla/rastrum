/**
 * The before/after rows admin actions record, through the real dispatcher
 * against a stand-in for Supabase Auth and PostgREST:
 *   - a failed `before` read stops the action before it writes;
 *   - a failed `after` read is recorded in the audit row as
 *     { snapshot_unavailable: true }, and the action still answers done;
 *   - user.ban's notification names the ban it inserted.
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
const COMMENT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const fail: Reply = { status: 500, body: { code: 'XX000', message: 'boom' } };

/** reads: replies for successive GETs of one table, in order. */
function stub(reads: Record<string, Reply[]>, writes: Record<string, Reply> = {}) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  const bodies: Record<string, unknown[]> = {};
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const key = `${method} ${u.pathname}`;
    seen.push(key);
    if (init?.body) (bodies[key] ??= []).push(JSON.parse(String(init.body)));
    const reply = (r: Reply) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return reply(ok({ id: 'admin-1', aud: 'authenticated', role: 'authenticated' }));
    if (u.pathname === '/rest/v1/user_roles') return reply(ok([{ role: 'admin', revoked_at: null, expires_at: null }]));
    if (u.pathname === '/rest/v1/rpc/consume_rate_limit_token') return reply(ok([{ allowed: true, retry_after_seconds: 0, tokens_remaining: 10 }]));
    if (u.pathname === '/rest/v1/app_feature_flags') return reply(ok(null));
    if (u.pathname === '/rest/v1/admin_audit' && method === 'POST') return reply({ status: 201, body: { id: 7 } });
    if (method === 'GET' && reads[u.pathname]?.length) return reply(reads[u.pathname].shift()!);
    return reply(writes[key] ?? ok(null));
  }) as typeof fetch;
  return { seen, bodies, restore: () => { globalThis.fetch = real; } };
}

const loose = { sanitizeOps: false, sanitizeResources: false };
const call = (action: string, payload: unknown) => handler(new Request(ENDPOINT, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_JWT}` },
  body: JSON.stringify({ action, reason: 'moderation test', payload }),
}));
const commentRow = { id: COMMENT, deleted_at: null, locked: false };

Deno.test({ name: 'admin snapshots: a failed before read stops the action before it writes', ...loose, fn: async () => {
  const s = stub({ '/rest/v1/observation_comments': [fail] });
  try {
    const res = await call('comment.hide', { comment_id: COMMENT });
    assertEquals(res.status, 500);
    await res.body?.cancel();
    assertEquals(s.seen.includes('PATCH /rest/v1/observation_comments'), false);
    assertEquals(s.seen.includes('POST /rest/v1/admin_audit'), false);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'admin snapshots: a failed before read stops an action that would otherwise go on and write', ...loose, fn: async () => {
  const s = stub({ '/rest/v1/user_badges': [fail] });
  try {
    const res = await call('badge.award_manual', { target_user_id: USER, badge_key: 'first_light' });
    assertEquals(res.status, 500);
    await res.body?.cancel();
    assertEquals(s.seen.includes('POST /rest/v1/user_badges'), false);
    assertEquals(s.seen.includes('POST /rest/v1/admin_audit'), false);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'admin snapshots: a target that does not exist is still "not found", not a failed read', ...loose, fn: async () => {
  const s = stub({ '/rest/v1/observation_comments': [{ status: 406, body: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows' } }] });
  try {
    const res = await call('comment.hide', { comment_id: COMMENT });
    assertEquals(res.status, 500);
    assertEquals(((await res.json()).error as string).includes('target not found'), true);
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'admin snapshots: a failed after read is recorded as unavailable, and the action is done', ...loose, fn: async () => {
  const s = stub({ '/rest/v1/observation_comments': [ok(commentRow), fail] });
  try {
    const res = await call('comment.hide', { comment_id: COMMENT });
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assertEquals(s.seen.includes('PATCH /rest/v1/observation_comments'), true);
    const audit = s.bodies['POST /rest/v1/admin_audit'][0] as { before: unknown; after: unknown };
    assertEquals(audit.before, commentRow);
    assertEquals(audit.after, { snapshot_unavailable: true, code: 'XX000' });
  } finally {
    s.restore();
  }
} });

Deno.test({ name: 'admin snapshots: user.ban notifies with the ban it inserted', ...loose, fn: async () => {
  const ban = { id: 'ban-9', user_id: USER, expires_at: null, revoked_at: null };
  const s = stub({ '/rest/v1/user_bans': [ok(null)] }, { 'POST /rest/v1/user_bans': { status: 201, body: ban } });
  try {
    const res = await call('user.ban', { target_user_id: USER, duration_hours: 24 });
    assertEquals(res.status, 200);
    await res.body?.cancel();
    const notice = s.bodies['POST /rest/v1/notifications'][0] as { payload: { ban_id: string } };
    assertEquals(notice.payload.ban_id, 'ban-9');
    assertEquals((s.bodies['POST /rest/v1/admin_audit'][0] as { after: unknown }).after, ban);
    assertEquals(s.seen.filter((k) => k === 'GET /rest/v1/user_bans').length, 1);
  } finally {
    s.restore();
  }
} });

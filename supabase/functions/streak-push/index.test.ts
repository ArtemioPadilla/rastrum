/**
 * streak-push consent: the push.streak_reminder toggle and quiet hours from
 * Profile → Notifications, and no push when the preference cannot be read.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function vapidKeys(): Promise<{ pub: string; priv: string }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const pad = (s: string) => s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return { pub: b64url(raw), priv: b64url(Uint8Array.from(atob(pad(jwk.d!)), (c) => c.charCodeAt(0))) };
}

// 01:55 UTC (the cron) = 19:55 the day before in Mexico City.
const NOW = new Date('2026-12-21T01:55:00Z');
const YESTERDAY_MX = '2026-12-19';
const TODAY_MX = '2026-12-20';

interface World {
  tz?: string;
  /** last_qualifying_day */
  last?: string;
  prefs?: Record<string, unknown>;
  rpc?: boolean | 'error';
  failUsers?: boolean;
  failStreaks?: boolean;
  /** The member's today as members_day answers it; 'error' fails the call. */
  today?: string | 'error';
}

async function run(w: World, now = NOW, body = '{}') {
  const keys = await vapidKeys();
  const sent: string[] = [];
  const rpcCalls: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = { from: () => ({ insert: (row) => { errors.push(row); return Promise.resolve({ error: null }); } }) };
  setErrorSinkClientForTests(sink);
  const env = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role', VAPID_PUBLIC_KEY: keys.pub, VAPID_PRIVATE_KEY: keys.priv };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const table = u.pathname.replace('/rest/v1/', '');
    if (table === 'rpc/notification_prefs_get') {
      rpcCalls.push(await req.json());
      if (w.rpc === 'error') return new Response(JSON.stringify({ code: 'PGRST202', message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      return ok(w.rpc ?? true);
    }
    if (table === 'rpc/members_day') {
      const body = await req.json() as { p_user_ids: string[] };
      if (w.today === 'error') return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      return ok(body.p_user_ids.map((id) => ({ user_id: id, day: w.today ?? TODAY_MX })));
    }
    if (table === 'push_subscriptions') return ok([{ id: 'p1', user_id: 'u1', endpoint: 'https://push.test/u1', p256dh: 'k', auth: 'a', tz: w.tz ?? 'America/Mexico_City' }]);
    if (table === 'users') {
      if (w.failUsers) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      return ok([{ id: 'u1', streak_digest_opt_in: true, notification_prefs: w.prefs ?? {}, timezone: null }]);
    }
    if (table === 'user_streaks' && w.failStreaks) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
    if (table === 'user_streaks') return ok([{ user_id: 'u1', last_qualifying_day: w.last ?? YESTERDAY_MX, current_days: 4 }]);
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const send = (endpoint: string) => { sent.push(endpoint); return Promise.resolve({ ok: true, status: 201 }); };
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' }, body }), { send, now: () => now });
    return { status: res.status, body: await res.json(), sent, rpcCalls, errors };
  } finally {
    globalThis.fetch = original;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

Deno.test('streak-push: toggle on → one push, checked against push.streak_reminder', async () => {
  const r = await run({ rpc: true });
  assertEquals(r.sent, ['https://push.test/u1']);
  assertEquals(r.rpcCalls, [{ p_uid: 'u1', p_channel: 'push', p_trigger: 'streak_reminder' }]);
  assertEquals(r.errors, []);
});

Deno.test('streak-push: toggle off → no push', async () => {
  const r = await run({ rpc: false });
  assertEquals([r.sent, r.body.pref_off], [[], 1]);
});

Deno.test('streak-push: an unreadable preference (RPC error) → no push, one function_errors row', async () => {
  const r = await run({ rpc: 'error' });
  assertEquals(r.status, 200);
  assertEquals([r.sent, r.body.pref_unknown], [[], 1]);
  assertEquals(r.errors.map((e) => e.code), ['pref_unknown']);
  assertEquals(JSON.stringify(r.errors).includes('u1'), false);
});

Deno.test('streak-push: the users read failing is a 500 and a function_errors row, not a quiet 200', async () => {
  const r = await run({ failUsers: true });
  assertEquals([r.status, r.sent], [500, []]);
  assertEquals(r.errors.map((e) => e.code), ['users_read_failed']);
});

Deno.test('streak-push: the streaks read failing is a 500 and a function_errors row, not "sent 0"', async () => {
  const r = await run({ failStreaks: true });
  assertEquals([r.status, r.sent], [500, []]);
  assertEquals(r.errors.map((e) => e.code), ['streaks_read_failed']);
});

const HOURLY = '{"mode":"hourly"}';

Deno.test('streak-push hourly mode: each timezone is reminded at 19:xx local, once a day', async () => {
  // 22:55 in Mexico City: not this run (it went out at 19:55).
  const late = await run({ rpc: true }, new Date('2026-12-21T04:55:00Z'), HOURLY);
  assertEquals([late.sent, late.body.candidates], [[], 0]);
  assertEquals((await run({ rpc: true }, NOW, HOURLY)).sent, ['https://push.test/u1']);
  // São Paulo (UTC-3) is reminded at 22:55 UTC = 19:55 local, outside the
  // default quiet hours (the fixed 01:55 UTC run is 22:55 there).
  const sp = await run({ rpc: true, tz: 'America/Sao_Paulo', last: '2026-12-19', today: '2026-12-20' }, new Date('2026-12-20T22:55:00Z'), HOURLY);
  assertEquals(sp.sent, ['https://push.test/u1']);
});

Deno.test('streak-push without the hourly body keeps the once-a-day run for every timezone', async () => {
  // Bogotá (UTC-5) is 20:55 at the 01:55 UTC run: still reminded.
  const r = await run({ rpc: true, tz: 'America/Bogota', last: '2026-12-19' });
  assertEquals(r.sent, ['https://push.test/u1']);
});

Deno.test('streak-push: quiet hours hold the push', async () => {
  const r = await run({ rpc: true, prefs: { quiet_hours: { start: 19, end: 21 } } });
  assertEquals([r.sent, r.body.quiet_hours], [[], 1]);
});

Deno.test("streak-push: yesterday is the member's, as the streak counts it, not the device's", async () => {
  // Observed at 19:00 on the 20th in Mexico (01:00 UTC on the 21st): the
  // streak's last day is the 20th, today for them, so no reminder.
  assertEquals((await run({ rpc: true, last: TODAY_MX })).sent, []);
  // Last day the 19th, their today the 20th: one day from breaking.
  assertEquals((await run({ rpc: true, last: YESTERDAY_MX })).sent, ['https://push.test/u1']);
  // Two days ago: already broken (or on its grace day), not "about to break".
  assertEquals((await run({ rpc: true, last: '2026-12-18' })).sent, []);
});

Deno.test('streak-push hourly mode asks for the day only of members due a reminder in this run', async () => {
  // 22:55 in Mexico City: nobody is at 19:xx, so the days are not read at all
  // (a failing read would otherwise fail the run).
  const late = await run({ rpc: true, today: 'error' }, new Date('2026-12-21T04:55:00Z'), HOURLY);
  assertEquals([late.status, late.sent], [200, []]);
});

Deno.test("streak-push: the members' days failing to read is a 500 and a function_errors row", async () => {
  const r = await run({ rpc: true, today: 'error' });
  assertEquals([r.status, r.sent], [500, []]);
  assertEquals(r.errors.map((e) => e.code), ['member_day_read_failed']);
});

// A run that cannot do its job must not answer 200: the ops heartbeat only
// sees non-2xx answers from the cron.
Deno.test('streak-push: VAPID keys missing → 503, nothing sent', async () => {
  const env: Record<string, string | undefined> = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role', VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY: undefined };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls++; return Promise.reject(new Error('no network expected')); };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }));
    assertEquals(res.status, 503);
    assertEquals((await res.json()).error, 'vapid_unconfigured');
    assertEquals(calls, 0);
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

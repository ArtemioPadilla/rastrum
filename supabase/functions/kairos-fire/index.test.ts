/**
 * Contract smoke tests for kairos-fire Edge Function.
 *
 * Auth model: cron-only — deployed --no-verify-jwt; access gated by the
 * X-Cron-Secret header via the shared requireCronSecret helper. Missing
 * or wrong secret → 403. Missing CRON_SECRET env on the EF side → 500.
 *
 * Happy-path (Web Push fan-out across users + weather + lunar) is skipped.
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handler } from './index.ts';

Deno.test('kairos-fire: missing X-Cron-Secret → 403', async () => {
  Deno.env.set('CRON_SECRET', 'expected-cron-secret');
  const res = await handler(new Request('http://localhost/', { method: 'POST' }));
  assertEquals(res.status, 403);
});

Deno.test('kairos-fire: wrong X-Cron-Secret → 403', async () => {
  Deno.env.set('CRON_SECRET', 'expected-cron-secret');
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'x-cron-secret': 'wrong' },
  }));
  assertEquals(res.status, 403);
});

Deno.test('kairos-fire: CRON_SECRET unset on EF → 500', async () => {
  Deno.env.delete('CRON_SECRET');
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'x-cron-secret': 'anything' },
  }));
  assertEquals(res.status, 500);
});

Deno.test('kairos-fire: correct secret + missing SUPABASE_URL → 500', async () => {
  Deno.env.set('CRON_SECRET', 'expected-cron-secret');
  Deno.env.delete('SUPABASE_URL');
  Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
  const res = await handler(new Request('http://localhost/', {
    method: 'POST',
    headers: { 'x-cron-secret': 'expected-cron-secret' },
  }));
  assertEquals(res.status, 500);
});

// Happy-path push fan-out requires real Supabase rows + VAPID keys + real
// push endpoints. TODO: integration test.
Deno.test.ignore('kairos-fire: happy path sends kairos pushes', () => {});

// ── consent: each push checks its own toggle, quiet hours, fails closed ──

import { KAIROS_TRIGGER } from './index.ts';
import { computeSunset } from '../_shared/sun.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function vapidKeys(): Promise<{ pub: string; priv: string }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const pad = (s: string) => s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const d = Uint8Array.from(atob(pad(jwk.d!)), (c) => c.charCodeAt(0));
  return { pub: b64url(raw), priv: b64url(d) };
}

interface KWorld {
  /** kairos subscriptions (golden_hour etc.) */
  subs?: Array<{ user_id: string; kind: string; last_sent_at: string | null }>;
  /** users signed up 3 days ago with no observations */
  day3?: string[];
  prefs?: Record<string, unknown>;
  /** what notification_prefs_get answers: a boolean, or 'error' (404, as when it did not exist) */
  rpc?: boolean | 'error';
  failUsers?: boolean;
  /** mm of rain in the last 12 h at the user's location */
  rain?: number;
  rpcByTrigger?: Record<string, boolean>;
  deviceTz?: string;
  profileTz?: string;
}

const UID = 'u1';
// A moment inside the golden-hour prompt window at the fallback location.
const SUNSET = computeSunset(19.4326, -99.1332, new Date('2026-12-21T18:00:00Z'))!;
const GOLDEN = new Date(SUNSET.getTime() - 20 * 60_000);

async function runKairos(w: KWorld, now = GOLDEN) {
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
  const push = (user_id: string) => ({ id: `p-${user_id}`, user_id, endpoint: `https://push.test/${user_id}`, p256dh: 'k', auth: 'a', tz: w.deviceTz ?? 'America/Mexico_City' });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const table = u.pathname.replace('/rest/v1/', '');
    const sel = u.searchParams.get('select') ?? '';
    if (table === 'rpc/notification_prefs_get') {
      const args = await req.json();
      rpcCalls.push(args);
      if (w.rpcByTrigger) return ok(w.rpcByTrigger[args.p_trigger] ?? true);
      if (w.rpc === 'error') return new Response(JSON.stringify({ code: 'PGRST202', message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      return ok(w.rpc ?? true);
    }
    if (table === 'users' && sel.includes('observation_count')) {
      return ok((w.day3 ?? []).map((id) => ({ id, created_at: '2026-12-18T00:00:00Z', observation_count: 0, notification_prefs: w.prefs?.[id] ?? {}, timezone: null })));
    }
    if (table === 'users') {
      if (w.failUsers) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      const ids = (u.searchParams.get('id') ?? '').replace(/^in\.\(|\)$/g, '').split(',').map((x) => x.replace(/"/g, ''));
      return ok(ids.map((id) => ({ id, notification_prefs: w.prefs?.[id] ?? {}, timezone: w.profileTz ?? null })));
    }
    if (table === 'kairos_subscriptions' && req.method === 'GET') {
      return ok(u.searchParams.get('kind') === 'eq.day3_nudge' ? [] : (w.subs ?? []));
    }
    if (table === 'kairos_subscriptions') return new Response(null, { status: 204 });
    if (table === 'push_subscriptions') {
      const ids = (u.searchParams.get('user_id') ?? '').replace(/^in\.\(|\)$/g, '').split(',').map((x) => x.replace(/"/g, ''));
      return ok(ids.map(push));
    }
    if (table === 'observations') return ok([]);
    if (table === 'weather_snapshots') {
      // weather.ts judges staleness by the real clock, not the injected one.
      return ok(w.rain ? [{ geohash5: 'x', precipitation_mm: w.rain, recorded_at: new Date().toISOString() }] : []);
    }
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const send = (endpoint: string) => { sent.push(endpoint); return Promise.resolve({ ok: true, status: 201 }); };
    const res = await handler(
      new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }),
      { send: send as never, now: () => now },
    );
    return { status: res.status, body: await res.json(), sent, rpcCalls, errors };
  } finally {
    globalThis.fetch = original;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

Deno.test('kairos-fire: an unreadable preference (RPC error) sends nothing and is reported once', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'golden_hour', last_sent_at: null }], day3: ['d1'], rpc: 'error' });
  assertEquals(r.status, 200);
  assertEquals(r.sent, []);
  assertEquals([r.body.pref_unknown, r.body.sent, r.body.day3_sent], [2, 0, 0]);
  assertEquals(r.errors.map((e) => e.code), ['pref_unknown']);
  assertEquals(JSON.stringify(r.errors).includes(UID), false);
});

Deno.test('kairos-fire: the users read failing also sends nothing', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'golden_hour', last_sent_at: null }], failUsers: true });
  assertEquals([r.sent, r.body.pref_unknown], [[], 1]);
});

Deno.test('kairos-fire: golden hour checks its own toggle; on → sent, off → not', async () => {
  const on = await runKairos({ subs: [{ user_id: UID, kind: 'golden_hour', last_sent_at: null }], rpc: true });
  assertEquals(on.sent, [`https://push.test/${UID}`]);
  assertEquals(on.rpcCalls, [{ p_uid: UID, p_channel: 'push', p_trigger: 'kairos_golden_hour' }]);
  const off = await runKairos({ subs: [{ user_id: UID, kind: 'golden_hour', last_sent_at: null }], rpc: false });
  assertEquals([off.sent, off.body.pref_off], [[], 1]);
});

Deno.test('kairos-fire: quiet hours hold a push (no RPC needed)', async () => {
  const prefs = { [UID]: { quiet_hours: { start: 17, end: 20 } } };
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'golden_hour', last_sent_at: null }], prefs, rpc: true });
  assertEquals([r.sent, r.body.quiet_hours, r.rpcCalls.length], [[], 1, 0]);
});

Deno.test('kairos-fire: the day-3 nudge goes through the same check', async () => {
  const sent = await runKairos({ day3: ['d1'], rpc: true });
  assertEquals(sent.sent, ['https://push.test/d1']);
  assertEquals(sent.rpcCalls, [{ p_uid: 'd1', p_channel: 'push', p_trigger: 'day3_nudge' }]);
  const off = await runKairos({ day3: ['d1'], rpc: false });
  assertEquals(off.sent, []);
});

Deno.test('kairos-fire: after rain checks the after_rain toggle, not golden hour', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 12, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.sent, [`https://push.test/${UID}`]);
  assertEquals(r.rpcCalls, [{ p_uid: UID, p_channel: 'push', p_trigger: 'after_rain' }]);
});

Deno.test('kairos-fire: a kind turned off falls through to the next allowed kind', async () => {
  const subs = [
    { user_id: UID, kind: 'after_rain', last_sent_at: null },
    { user_id: UID, kind: 'golden_hour', last_sent_at: null },
  ];
  const prefs = { [UID]: { push: { after_rain: false } } };
  // The fake RPC answers for every trigger, so route per trigger here.
  const r = await runKairos({ subs, prefs, rain: 12, rpcByTrigger: { after_rain: false, kairos_golden_hour: true } });
  assertEquals(r.sent, [`https://push.test/${UID}`]);
  assertEquals(r.rpcCalls.map((c) => c.p_trigger), ['after_rain', 'kairos_golden_hour']);
  assertEquals(r.body.pref_off, 1);
});

Deno.test('kairos-fire: quiet hours use the profile timezone when the device has none', async () => {
  // 21:00 UTC = 22:00 in Madrid (quiet), 15:00 in Mexico City (not).
  const r = await runKairos({
    subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 12, rpc: true,
    deviceTz: '', profileTz: 'Europe/Madrid',
  }, new Date('2026-12-21T21:00:00Z'));
  assertEquals([r.sent, r.body.quiet_hours], [[], 1]);
});

Deno.test('kairos-fire: every kind maps to its Profile → Notifications toggle', () => {
  assertEquals(KAIROS_TRIGGER, { golden_hour: 'kairos_golden_hour', after_rain: 'after_rain', lunar_event: 'lunar_event' });
});

/**
 * Contract smoke tests for kairos-fire Edge Function.
 *
 * Auth model: cron-only — deployed --no-verify-jwt; access gated by the
 * X-Cron-Secret header via the shared requireCronSecret helper. Missing
 * or wrong secret → 403. Missing CRON_SECRET env on the EF side → 500.
 *
 * Happy-path (Web Push fan-out across users + weather + lunar) is skipped.
 */
import { assertEquals } from '@std/assert';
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
  /** mm of rain Open-Meteo reports for every cell in the last 12 h, or 'error' */
  rain?: number | 'error';
  /** cells already in weather_snapshots (key → mm), younger than an hour */
  cached?: Record<string, number>;
  /** users with no observed location */
  noLocation?: string[];
  /** last-observation point per user ([lng, lat]); default: Mexico City */
  points?: Record<string, [number, number]>;
  maxCells?: number;
  failLastPoints?: boolean;
  /** Open-Meteo answers 503 to this many calls, then normally */
  failFirst?: number;
  rpcByTrigger?: Record<string, boolean>;
  /** per user, per trigger answers of notification_prefs_get (default true) */
  rpcByUser?: Record<string, Record<string, boolean>>;
  deviceTz?: string;
  profileTz?: string;
  /** day3_nudge rows already in kairos_subscriptions; runs append to it */
  day3Records?: string[];
  /** the day3_nudge read / write fails */
  failDay3Read?: boolean;
  failDay3Write?: boolean;
}

// The kinds the database accepts, read from the schema's CHECK so the fake
// rejects what production rejects (23514).
const SCHEMA = Deno.readTextFileSync(new URL('../../../docs/specs/infra/supabase-schema.sql', import.meta.url));
const KIND_CHECK = [...SCHEMA.matchAll(/ADD CONSTRAINT kairos_subscriptions_kind_check\s+CHECK \(kind IN \(([^)]*)\)\)/g)].at(-1)?.[1] ?? '';
const ALLOWED_KINDS = new Set([...KIND_CHECK.matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1]));

const UID = 'u1';

/** EWKB hex of a 4326 point ([lng, lat]), little-endian. */
function ewkbHex([lng, lat]: [number, number]): string {
  const b = new DataView(new ArrayBuffer(25));
  b.setUint8(0, 1);
  b.setUint32(1, 0x20000001, true);
  b.setUint32(5, 4326, true);
  b.setFloat64(9, lng, true);
  b.setFloat64(17, lat, true);
  return [...new Uint8Array(b.buffer)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}
// A moment inside the golden-hour prompt window at the fallback location.
const SUNSET = computeSunset(19.4326, -99.1332, new Date('2026-12-21T18:00:00Z'))!;
const GOLDEN = new Date(SUNSET.getTime() - 20 * 60_000);

async function runKairos(w: KWorld, now = GOLDEN) {
  const keys = await vapidKeys();
  const sent: string[] = [];
  const payloads: { url?: string }[] = [];
  /** record:<uid> / send:<endpoint>, in order */
  const log: string[] = [];
  w.day3Records ??= [];
  const lastPointCalls: string[][] = [];
  const snapshots = { reads: [] as string[], inserted: [] as Array<{ geohash5: string; precipitation_mm: number }>, pruned: [] as string[] };
  const meteoCalls: string[] = [];
  const weatherFetch = (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    meteoCalls.push(u.searchParams.get('latitude') ?? '');
    if (w.rain === 'error') return Promise.resolve(new Response('busy', { status: 503 }));
    if ((w.failFirst ?? 0) >= meteoCalls.length) return Promise.resolve(new Response('busy', { status: 503 }));
    const n = (u.searchParams.get('latitude') ?? '').split(',').length;
    const t = Math.floor(now.getTime() / 1000 / 3600) * 3600;
    const one = { hourly: { time: [t - 7200, t - 3600, t], precipitation: [0, w.rain ?? 0, 0] } };
    return Promise.resolve(new Response(JSON.stringify(n === 1 ? one : Array.from({ length: n }, () => one)), { status: 200 }));
  };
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
      if (w.rpcByUser) return ok(w.rpcByUser[args.p_uid]?.[args.p_trigger] ?? true);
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
      if (u.searchParams.get('kind') === 'eq.day3_nudge') {
        if (w.failDay3Read) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
        return ok(w.day3Records!.map((user_id) => ({ user_id, last_sent_at: '2026-12-20T00:00:00Z' })));
      }
      return ok(w.subs ?? []);
    }
    if (table === 'kairos_subscriptions' && req.method === 'POST') {
      const body = await req.json();
      const rows = Array.isArray(body) ? body : [body];
      for (const row of rows) {
        if (!ALLOWED_KINDS.has(row.kind)) {
          return new Response(JSON.stringify({ code: '23514', message: 'violates check constraint "kairos_subscriptions_kind_check"' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
      }
      if (w.failDay3Write && rows.some((r) => r.kind === 'day3_nudge')) {
        return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      for (const row of rows) if (row.kind === 'day3_nudge') { w.day3Records!.push(row.user_id); log.push(`record:${row.user_id}`); }
      return new Response(null, { status: 201 });
    }
    if (table === 'kairos_subscriptions') return new Response(null, { status: 204 });
    if (table === 'push_subscriptions') {
      const ids = (u.searchParams.get('user_id') ?? '').replace(/^in\.\(|\)$/g, '').split(',').map((x) => x.replace(/"/g, ''));
      return ok(ids.map(push));
    }
    if (table === 'rpc/kairos_last_points') {
      const { p_user_ids: ids } = await req.json() as { p_user_ids: string[] };
      lastPointCalls.push(ids);
      if (w.failLastPoints) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      // A geography comes back as EWKB hex, as PostgREST returns it.
      return ok(ids.filter((id) => !(w.noLocation ?? []).includes(id)).map((id) => ({
        observer_id: id, location: ewkbHex(w.points?.[id] ?? [-99.1332, 19.4326]),
      })));
    }
    if (table === 'weather_snapshots' && req.method === 'DELETE') { snapshots.pruned.push(u.searchParams.get('recorded_at') ?? ''); return new Response(null, { status: 204 }); }
    if (table === 'weather_snapshots' && req.method === 'POST') { snapshots.inserted.push(...await req.json()); return new Response(null, { status: 201 }); }
    if (table === 'weather_snapshots') {
      snapshots.reads.push(u.searchParams.get('geohash5') ?? '');
      return ok(Object.entries(w.cached ?? {}).map(([geohash5, mm]) => ({ geohash5, precipitation_mm: mm, recorded_at: now.toISOString() })));
    }
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const send = (endpoint: string, ...rest: unknown[]) => {
      sent.push(endpoint); log.push(`send:${endpoint}`); payloads.push(rest[5] as { url?: string });
      return Promise.resolve({ ok: true, status: 201 });
    };
    const res = await handler(
      new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }),
      { send: send as never, now: () => now, weatherFetch: weatherFetch as typeof fetch, maxCells: w.maxCells, retryDelayMs: 1 },
    );
    return { status: res.status, body: await res.json(), sent, payloads, rpcCalls, errors, log, snapshots, meteoCalls, lastPointCalls };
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
  // A tap opens the observe page, whatever the hour (sw.js falls back by hour without a url).
  assertEquals(sent.payloads.map((p) => p.url), ['/es/observar/']);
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

// ── day-3 nudge: one-time, recorded before it is sent ──

Deno.test('kairos-fire: day3_nudge is an allowed kind in the schema CHECK', () => {
  assertEquals(ALLOWED_KINDS.has('day3_nudge'), true);
});

Deno.test('kairos-fire: the day-3 nudge is recorded before it is sent, and sent once', async () => {
  const w: KWorld = { day3: ['d1'], rpc: true };
  const first = await runKairos(w);
  assertEquals(first.log, ['record:d1', 'send:https://push.test/d1']);
  assertEquals(first.body.day3_sent, 1);
  // The cron fires again 15 minutes later (and the next day): nothing more.
  const again = await runKairos(w, new Date(GOLDEN.getTime() + 15 * 60_000));
  assertEquals(again.sent, []);
  const nextDay = await runKairos(w, new Date(GOLDEN.getTime() + 24 * 60 * 60_000));
  assertEquals(nextDay.sent, []);
});

Deno.test('kairos-fire: if the record cannot be written, nothing is sent and it is reported', async () => {
  const r = await runKairos({ day3: ['d1'], rpc: true, failDay3Write: true });
  assertEquals(r.sent, []);
  assertEquals(r.body.day3_record_errors, 1);
  assertEquals(r.errors.map((e) => e.code), ['day3_record_failed']);
  assertEquals(JSON.stringify(r.errors).includes('d1'), false);
});

Deno.test('kairos-fire: if earlier sends cannot be read, no day-3 nudge goes out', async () => {
  const r = await runKairos({ day3: ['d1', 'd2'], rpc: true, failDay3Read: true });
  assertEquals(r.sent, []);
  assertEquals(r.errors.map((e) => e.code), ['day3_record_failed']);
});

Deno.test('kairos-fire: a nudge turned off writes no record', async () => {
  const w: KWorld = { day3: ['d1'], rpc: false };
  const r = await runKairos(w);
  assertEquals([r.sent, r.log, w.day3Records], [[], [], []]);
});

// A run that cannot do its job must not answer 200: the ops heartbeat only
// sees non-2xx answers from the cron.
Deno.test('kairos-fire: VAPID keys missing → 503, nothing sent', async () => {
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

// ── after rain: Open-Meteo by coarse cell, cached for an hour ──

const CDMX_CELL = '19.4,-99.2';

Deno.test('kairos-fire: rain is fetched for the coarse cell, cached, and old rows pruned', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 8, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.status, 200);
  assertEquals(r.sent, [`https://push.test/${UID}`]);
  assertEquals(r.meteoCalls, ['19.4']);
  assertEquals(r.snapshots.inserted.map((x) => [x.geohash5, x.precipitation_mm]), [[CDMX_CELL, 8]]);
  assertEquals(r.snapshots.pruned, ['lt.2026-12-19T16:00:00.000Z']);
  assertEquals([r.body.rain_cells, r.body.rain_fetched, r.body.rain_cached], [1, 1, 0]);
});

Deno.test('kairos-fire: a cell cached within the hour is not fetched again', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], cached: { [CDMX_CELL]: 9 }, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals([r.meteoCalls, r.sent.length, r.body.rain_cached], [[], 1, 1]);
});

Deno.test('kairos-fire: under the threshold, no rain prompt', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 4, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals([r.status, r.sent], [200, []]);
});

Deno.test('kairos-fire: an Open-Meteo failure is a 502 and no rain prompt, not a cached dry day', async () => {
  const subs = [
    { user_id: UID, kind: 'after_rain', last_sent_at: null },
    { user_id: UID, kind: 'golden_hour', last_sent_at: null },
  ];
  const r = await runKairos({ subs, rain: 'error', rpc: true });
  assertEquals(r.status, 502);
  assertEquals(r.meteoCalls.length, 2);
  // The after-rain toggle is read before the rain; golden hour, due in this
  // run only, still goes out.
  assertEquals(r.rpcCalls.map((c) => c.p_trigger), ['after_rain', 'kairos_golden_hour']);
  assertEquals([r.body.rain_failed, r.body.rain_unknown], [1, 1]);
  assertEquals(r.snapshots.inserted, []);
  assertEquals(r.errors.map((e) => e.code), ['weather_fetch_failed']);
});

Deno.test('kairos-fire: only cells of users who can still be prompted today are asked', async () => {
  const subs = [
    { user_id: 'a', kind: 'after_rain', last_sent_at: '2026-12-21T15:00:00Z' },
    { user_id: 'b', kind: 'golden_hour', last_sent_at: null },
    { user_id: 'c', kind: 'after_rain', last_sent_at: null },
    { user_id: 'd', kind: 'after_rain', last_sent_at: null },
  ];
  const points: Record<string, [number, number]> = { a: [-103.35, 20.67], b: [-89.6, 20.97], c: [-99.13, 19.43] };
  const r = await runKairos({ subs, points, noLocation: ['d'], rain: 0, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.meteoCalls, ['19.4']);
  assertEquals(r.body.rain_cells, 1);
});

Deno.test('kairos-fire: the per-run cell cap is applied and reported; the rest wait', async () => {
  const subs = ['a', 'b', 'c'].map((user_id) => ({ user_id, kind: 'after_rain', last_sent_at: null }));
  const points: Record<string, [number, number]> = { a: [-99.13, 19.43], b: [-103.35, 20.67], c: [-89.6, 20.97] };
  const r = await runKairos({ subs, points, rain: 7, rpc: true, maxCells: 2 }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.status, 200);
  assertEquals([r.body.rain_fetched, r.body.rain_capped, r.body.rain_unknown], [2, 1, 1]);
  assertEquals(r.sent.length, 2);
  assertEquals(r.errors.map((e) => e.code), ['rain_cells_capped']);
  // The next run starts elsewhere in the list, so every cell is reached.
  const later = await runKairos({ subs, points, rain: 7, rpc: true, maxCells: 2 }, new Date('2026-12-21T16:15:00Z'));
  const asked = new Set([...r.meteoCalls, ...later.meteoCalls].flatMap((x) => x.split(',')));
  assertEquals(asked.size, 3);
});

import { sumWindow } from '../_shared/weather.ts';

Deno.test('weather: the 12 hourly values are summed; all missing is unknown, not 0', () => {
  const now = new Date('2026-12-21T16:07:00Z');
  const t = Date.UTC(2026, 11, 21, 16) / 1000;
  const time = Array.from({ length: 12 }, (_, i) => t - (11 - i) * 3600);
  assertEquals(sumWindow({ hourly: { time, precipitation: time.map(() => 0.5) } }, now), 6);
  assertEquals(sumWindow({ hourly: { time, precipitation: time.map(() => null) } }, now), null);
  assertEquals(sumWindow({ hourly: { time: [t + 3600], precipitation: [9] } }, now), null);
  assertEquals(sumWindow({}, now), null);
});

Deno.test('kairos-fire: one failed Open-Meteo call is retried; a good retry is a normal run', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 8, failFirst: 1, rpc: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.status, 200);
  assertEquals(r.meteoCalls.length, 2);
  assertEquals(r.sent, [`https://push.test/${UID}`]);
  assertEquals([r.body.rain_failed, r.errors.length], [0, 0]);
});

Deno.test('kairos-fire: last points come one per subscriber from the RPC, read from EWKB hex', async () => {
  const subs = Array.from({ length: 600 }, (_, i) => ({ user_id: `u${i}`, kind: 'after_rain', last_sent_at: null }));
  const points: Record<string, [number, number]> = { u599: [-103.35, 20.67] };
  const r = await runKairos({ subs, points, rain: 0, rpc: true, maxCells: 5 }, new Date('2026-12-21T16:00:00Z'));
  assertEquals(r.lastPointCalls.length, 1);
  assertEquals(r.lastPointCalls[0].length, 600);
  // u599 (the last) still has its own place: its cell is asked for.
  assertEquals(r.meteoCalls.join(',').split(',').sort(), ['19.4', '20.6']);
});

Deno.test('kairos-fire: a failed last-points read is reported, and no rain prompt goes out', async () => {
  const r = await runKairos({ subs: [{ user_id: UID, kind: 'after_rain', last_sent_at: null }], rain: 9, rpc: true, failLastPoints: true }, new Date('2026-12-21T16:00:00Z'));
  assertEquals([r.sent, r.meteoCalls], [[], []]);
  assertEquals(r.errors.map((e) => e.code), ['last_points_failed']);
});

Deno.test('kairos-fire: people who turned after-rain off are not asked about and do not use the cap', async () => {
  const subs = [
    { user_id: 'off', kind: 'after_rain', last_sent_at: null },
    { user_id: 'off', kind: 'golden_hour', last_sent_at: null },
    { user_id: 'on', kind: 'after_rain', last_sent_at: null },
  ];
  const points: Record<string, [number, number]> = { off: [-103.35, 20.67], on: [-99.13, 19.43] };
  const r = await runKairos({ subs, points, rain: 0, rpcByTrigger: { after_rain: true, kairos_golden_hour: true }, maxCells: 1 });
  // With everyone on, both cells count.
  assertEquals(r.body.rain_cells, 2);
  const r2 = await runKairos({ subs, points, rain: 0, rpcByUser: { off: { after_rain: false } }, maxCells: 1 });
  assertEquals(r2.body.rain_cells, 1);
  assertEquals([r2.meteoCalls, r2.body.rain_capped, r2.body.pref_off], [['19.4'], 0, 1]);
  // Each toggle is read once per run.
  assertEquals(r2.rpcCalls.filter((c) => c.p_uid === 'off' && c.p_trigger === 'after_rain').length, 1);
});

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  countVerdict,
  inQuietHours,
  localHour,
  newConsentCounts,
  pushVerdict,
  resolveTz,
  triggerAllowed,
} from './push-consent.ts';

function rpcDb(answer: { data?: unknown; error?: unknown } | 'throw') {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    db: {
      rpc(fn: string, args: Record<string, unknown>) {
        calls.push({ fn, args });
        if (answer === 'throw') return Promise.reject(new Error('network'));
        return Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null });
      },
    },
  };
}

// 18:00 UTC = 12:00 in Mexico City (UTC-6).
const NOON_MX = new Date('2026-12-21T18:00:00Z');
const NIGHT_MX = new Date('2026-12-21T05:00:00Z'); // 23:00 the day before in MX

Deno.test('triggerAllowed: only a boolean answer counts; an error or anything else is unknown', async () => {
  assertEquals(await triggerAllowed(rpcDb({ data: true }).db, 'u', 't'), true);
  assertEquals(await triggerAllowed(rpcDb({ data: false }).db, 'u', 't'), false);
  // The bug: notification_prefs_get did not exist, the RPC errored with
  // data null, and callers that only skipped on `false` sent anyway.
  assertEquals(await triggerAllowed(rpcDb({ error: { code: 'PGRST202' } }).db, 'u', 't'), null);
  assertEquals(await triggerAllowed(rpcDb({ data: null }).db, 'u', 't'), null);
  assertEquals(await triggerAllowed(rpcDb({ data: true, error: { message: 'x' } }).db, 'u', 't'), null);
  assertEquals(await triggerAllowed(rpcDb({ data: 'true' }).db, 'u', 't'), null);
  assertEquals(await triggerAllowed(rpcDb('throw').db, 'u', 't'), null);
  const { db, calls } = rpcDb({ data: true });
  await triggerAllowed(db, 'user-1', 'streak_reminder');
  assertEquals(calls, [{ fn: 'notification_prefs_get', args: { p_uid: 'user-1', p_channel: 'push', p_trigger: 'streak_reminder' } }]);
});

Deno.test('inQuietHours: the 22:00–07:00 the UI shows applies until changed', () => {
  assertEquals(inQuietHours({}, 'America/Mexico_City', NIGHT_MX), true);
  assertEquals(inQuietHours(null, 'America/Mexico_City', NOON_MX), false);
  assertEquals(inQuietHours({ quiet_hours: { start: 22, end: 7 } }, 'UTC', new Date('2026-12-21T06:59:00Z')), true);
  assertEquals(inQuietHours({ quiet_hours: { start: 22, end: 7 } }, 'UTC', new Date('2026-12-21T07:00:00Z')), false);
  assertEquals(inQuietHours({ quiet_hours: { start: 22, end: 7 } }, 'UTC', new Date('2026-12-21T21:59:00Z')), false);
});

Deno.test('inQuietHours: custom, same-day and empty windows', () => {
  const at = (h: number) => new Date(`2026-12-21T${String(h).padStart(2, '0')}:30:00Z`);
  const day = { quiet_hours: { start: 9, end: 17 } };
  assertEquals([8, 9, 16, 17].map((h) => inQuietHours(day, 'UTC', at(h))), [false, true, true, false]);
  assertEquals(inQuietHours({ quiet_hours: { start: 0, end: 0 } }, 'UTC', at(3)), false);
  // Garbage falls back to the shown defaults, never to "no quiet hours".
  assertEquals(inQuietHours({ quiet_hours: { start: 'x', end: 99 } }, 'UTC', at(23)), true);
});

Deno.test('timezones: the device first, then the profile, then UTC', () => {
  assertEquals(resolveTz('America/Mexico_City', 'Europe/Madrid'), 'America/Mexico_City');
  assertEquals(resolveTz('', 'Europe/Madrid'), 'Europe/Madrid');
  assertEquals(resolveTz('Not/AZone', null), 'UTC');
  assertEquals(localHour('America/Mexico_City', NOON_MX), 12);
  assertEquals(localHour('Not/AZone', NOON_MX), null);
});

Deno.test('pushVerdict: no users row, quiet hours, toggle off, unreadable, send', async () => {
  const row = { notification_prefs: {}, timezone: null };
  assertEquals(await pushVerdict(rpcDb({ data: true }).db, 'u', 't', undefined, 'UTC', NOON_MX), 'unknown');
  const quiet = rpcDb({ data: true });
  assertEquals(await pushVerdict(quiet.db, 'u', 't', row, 'America/Mexico_City', NIGHT_MX), 'quiet');
  assertEquals(quiet.calls.length, 0);
  assertEquals(await pushVerdict(rpcDb({ data: false }).db, 'u', 't', row, 'America/Mexico_City', NOON_MX), 'off');
  assertEquals(await pushVerdict(rpcDb({ error: { message: 'x' } }).db, 'u', 't', row, 'America/Mexico_City', NOON_MX), 'unknown');
  assertEquals(await pushVerdict(rpcDb({ data: true }).db, 'u', 't', row, 'America/Mexico_City', NOON_MX), 'send');
  // The profile's timezone is used when the device has none.
  assertEquals(await pushVerdict(rpcDb({ data: true }).db, 'u', 't', { notification_prefs: {}, timezone: 'America/Mexico_City' }, '', NIGHT_MX), 'quiet');
});

Deno.test('countVerdict', () => {
  const c = newConsentCounts();
  for (const v of ['send', 'off', 'quiet', 'unknown', 'unknown'] as const) countVerdict(c, v);
  assertEquals(c, { pref_off: 1, quiet_hours: 1, pref_unknown: 2 });
});

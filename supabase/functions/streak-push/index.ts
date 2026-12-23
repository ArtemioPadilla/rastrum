/**
 * /functions/v1/streak-push — nightly streak-reminder push fan-out.
 *
 * Spec: docs/runbooks/ux-backlog.md → ux-streak-push.
 *
 * Body {"mode":"hourly"} (an hourly cron at :55): a push subscription is
 * handled only in the run where its own local time (push_subscriptions.tz)
 * is 19:xx, so every timezone gets one reminder at 19:55 local, outside
 * the default 22–07 quiet hours. Any other body: the original once-a-day
 * run (01:55 UTC) for every subscription. The cron switches to hourly in a
 * follow-up, after this version is deployed: an hourly cron calling the
 * old version would remind everyone every hour. For every push subscription whose owner has streak_digest_opt_in = true
 * and whose `user_streaks.last_qualifying_day` is exactly *yesterday*
 * (== streak alive but at risk of breaking tomorrow), send one Web Push
 * via the VAPID-authenticated transport.
 *
 * Required env vars:
 *   SUPABASE_URL                  Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY     Bypasses RLS to read subscriptions
 *   VAPID_PUBLIC_KEY              Base64-URL public key
 *   VAPID_PRIVATE_KEY             Base64-URL EC private key (P-256)
 *   VAPID_SUBJECT                 mailto:owner@rastrum.org or https://rastrum.org
 *
 * If any VAPID secret is unset the function exits with `vapid_unconfigured`
 * — the operator hasn't run the steps in docs/runbooks/rotate-secret.md
 * yet. The cron continues to fire nightly; nothing breaks.
 *
 * Schedule via pg_cron — see docs/specs/infra/cron-schedules.sql
 * (`streak-push-nightly` job).
 *
 * Consent (_shared/push-consent.ts): the push.streak_reminder toggle and
 * quiet hours from Profile → Notifications. A preference that cannot be
 * read means no push (pref_unknown, one function_errors row per run).
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import { countVerdict, localHour, newConsentCounts, pushVerdict, resolveTz, type ConsentRow } from '../_shared/push-consent.ts';

/** Local hour (in the subscription's timezone) the reminder goes out. */
export const STREAK_LOCAL_HOUR = 19;

interface PushSub {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  tz: string;
}

// ─────────────── VAPID JWT ───────────────
//
// The bare minimum to satisfy the "VAPID protocol":
//   1. ES256 JWT with `aud` (origin of the push endpoint), `exp`,
//      `sub` (operator contact).
//   2. Authorization: vapid t=<jwt>, k=<public-key-base64url>
//
// Web crypto does the signing — no native deps. Skips encrypted
// payloads (we send the request with no body, which is valid Web Push)
// and instead relies on the SW to fetch the actual content. That keeps
// this function tiny and the VAPID-only path testable.

function b64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDecode(s: string): Uint8Array {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const norm = (s + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function importVapidPrivateKey(privateKeyB64Url: string, publicKeyB64Url: string): Promise<CryptoKey> {
  // VAPID keys are raw 32-byte EC scalars. Wrap into a JWK so SubtleCrypto
  // can import. The public key is needed for the `crv`/`x`/`y` JWK fields.
  const priv = b64UrlDecode(privateKeyB64Url);
  const pub = b64UrlDecode(publicKeyB64Url);
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error('VAPID public key must be uncompressed (65 bytes, starts with 0x04)');
  }
  const x = pub.slice(1, 33);
  const y = pub.slice(33, 65);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: b64UrlEncode(priv),
    x: b64UrlEncode(x),
    y: b64UrlEncode(y),
    ext: true,
  };
  return await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

async function signVapidJwt(
  privateKey: CryptoKey,
  audience: string,
  subject: string,
  ttlSeconds = 12 * 3600,
): Promise<string> {
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    sub: subject,
  };
  const headerB64 = b64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = b64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${b64UrlEncode(sig)}`;
}

async function sendPushNoPayload(
  endpoint: string,
  privateKey: CryptoKey,
  publicKeyB64Url: string,
  subject: string,
): Promise<{ ok: boolean; status: number }> {
  const aud = new URL(endpoint).origin;
  const jwt = await signVapidJwt(privateKey, aud, subject);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `vapid t=${jwt}, k=${publicKeyB64Url}`,
      'TTL': '86400',
      'Content-Length': '0',
    },
  });
  return { ok: res.ok, status: res.status };
}

// ─────────────── "yesterday" ───────────────
//
// "Streak about to break" == the last qualifying day is exactly the day
// before the member's today. Both are the member's own days as
// recompute_streak counts them (member_day() in supabase-schema.sql), so
// the server says which day it is for each one (members_day).

/** Whole days from `from` to `to`, both YYYY-MM-DD calendar days. */
export function daysBetween(from: string, to: string): number | null {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(from) || !iso.test(to)) return null;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

// ─────────────── HTTP handler ───────────────

/** {"mode":"hourly"} in the body selects the per-timezone schedule. */
export async function isHourlyRun(req: Request): Promise<boolean> {
  try {
    const body = await req.clone().json();
    return (body as { mode?: unknown } | null)?.mode === 'hourly';
  } catch {
    return false;
  }
}

type Sender = (endpoint: string, key: CryptoKey, vapidPub: string, subject: string) => Promise<{ ok: boolean; status: number }>;

export async function handler(
  req: Request,
  deps: { send?: Sender; now?: () => Date } = {},
): Promise<Response> {
  const send = deps.send ?? sendPushNoPayload;
  const now = (deps.now ?? (() => new Date()))();
  const denied = requireCronSecret(req);
  if (denied) return denied;
  const hourly = await isHourlyRun(req);

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const vapidPub = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPriv = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:owner@rastrum.org';

  if (!url || !role) return new Response('Function not configured', { status: 500 });
  // 503, not 200: a run that cannot send anything must show up in the ops
  // heartbeat (it alerts on non-2xx) instead of looking like "0 to send".
  if (!vapidPub || !vapidPriv) {
    return new Response(JSON.stringify({ error: 'vapid_unconfigured', sent: 0 }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: subs, error } = await db
    .from('push_subscriptions')
    .select('id, user_id, endpoint, p256dh, auth, tz')
    .returns<PushSub[]>();
  if (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }
  if (!subs?.length) {
    return new Response(JSON.stringify({ sent: 0, candidates: 0 }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // Filter by user opt-in + at-risk streak. We pull the join in two
  // batched queries to keep this in service-role land.
  const userIds = Array.from(new Set(subs.map(s => s.user_id)));
  const { data: users, error: usersErr } = await db
    .from('users')
    .select('id, streak_digest_opt_in, notification_prefs, timezone')
    .in('id', userIds)
    .returns<Array<{ id: string; streak_digest_opt_in: boolean | null } & ConsentRow>>();
  if (usersErr) {
    // Without opt-ins and preferences nobody can be reminded: say so
    // instead of answering 200 with sent 0.
    await recordFunctionError('streak-push', 'users_read_failed', { severity: 'error' });
    return new Response(JSON.stringify({ error: 'users_read_failed', sent: 0 }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }
  const optedIn = new Set((users ?? []).filter(u => u.streak_digest_opt_in).map(u => u.id));
  const consentRow = new Map<string, ConsentRow>((users ?? []).map(u => [u.id, u]));
  const consent = newConsentCounts();

  const { data: streaks, error: streaksErr } = await db
    .from('user_streaks')
    .select('user_id, last_qualifying_day, current_days')
    .in('user_id', userIds)
    .returns<{ user_id: string; last_qualifying_day: string | null; current_days: number }[]>();
  if (streaksErr) {
    // Without streaks nobody is one day from breaking one: not "sent 0".
    await recordFunctionError('streak-push', 'streaks_read_failed', { severity: 'error' });
    return new Response(JSON.stringify({ error: 'streaks_read_failed', sent: 0 }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }
  const streakByUser = new Map<string, { last: string | null; days: number }>();
  (streaks ?? []).forEach(s => streakByUser.set(s.user_id, { last: s.last_qualifying_day, days: s.current_days }));

  // The subscriptions this run is for (their device at 19:xx when hourly),
  // and each of their members' today, as the streak counts it.
  const due = subs.filter((sub) =>
    (!hourly || localHour(resolveTz(sub.tz), now) === STREAK_LOCAL_HOUR)
    && optedIn.has(sub.user_id)
    && (streakByUser.get(sub.user_id)?.days ?? 0) >= 1);
  const askDay = Array.from(new Set(due.map((sub) => sub.user_id)));
  const todayByUser = new Map<string, string>();
  if (askDay.length) {
    const { data: days, error: daysErr } = await db
      .rpc('members_day', { p_user_ids: askDay })
      .returns<{ user_id: string; day: string }[]>();
    if (daysErr) {
      await recordFunctionError('streak-push', 'member_day_read_failed', { severity: 'error' });
      return new Response(JSON.stringify({ error: 'member_day_read_failed', sent: 0 }), {
        status: 500, headers: { 'content-type': 'application/json' },
      });
    }
    (days ?? []).forEach((d) => todayByUser.set(d.user_id, d.day));
  }

  const privateKey = await importVapidPrivateKey(vapidPriv, vapidPub);

  let sent = 0;
  let candidates = 0;
  let errored = 0;
  let cleanupErrors = 0;

  for (const sub of due) {
    const streak = streakByUser.get(sub.user_id);
    if (!streak) continue;
    // "1 day from breaking" == the last qualifying day was the member's yesterday.
    const today = todayByUser.get(sub.user_id);
    if (!streak.last || !today || daysBetween(streak.last, today) !== 1) continue;
    candidates++;

    // Profile → Notifications (#870): toggle and quiet hours; fail closed.
    const verdict = await pushVerdict(db, sub.user_id, 'streak_reminder', consentRow.get(sub.user_id), sub.tz, now);
    countVerdict(consent, verdict);
    if (verdict !== 'send') continue;

    try {
      const r = await send(sub.endpoint, privateKey, vapidPub, vapidSubject);
      if (r.ok) sent++;
      else if (r.status === 404 || r.status === 410) {
        // Subscription is gone — clean it up so we don't keep retrying.
        const { error: goneErr } = await db.from('push_subscriptions').delete().eq('id', sub.id);
        if (goneErr) cleanupErrors++;
      } else {
        errored++;
      }
    } catch {
      errored++;
    }
  }

  if (consent.pref_unknown > 0) {
    await recordFunctionError('streak-push', 'pref_unknown', { severity: 'warn', context: { count: consent.pref_unknown } });
  }
  if (cleanupErrors > 0) {
    await recordFunctionError('streak-push', 'stale_push_delete_failed', { severity: 'warn', context: { count: cleanupErrors } });
  }

  return new Response(JSON.stringify({ sent, candidates, errored, total: subs.length, ...consent }), {
    headers: { 'content-type': 'application/json' },
  });
}

serve(withErrorReporting('streak-push', (req) => handler(req)));

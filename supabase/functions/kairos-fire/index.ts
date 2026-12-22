/**
 * /functions/v1/kairos-fire — kairos contextual prompt fan-out.
 *
 * Spec: docs/specs/modules/34-kairos-prompts.md (#724).
 *
 * Fires every 15 minutes via pg_cron. For each user with an opted-in
 * kairos subscription, picks the best trigger and sends one Web Push.
 *
 * Triggers (in priority order for 1/day cap):
 *   after_rain   — ≥ 5 mm in last 12 h in the coarse cell of the user's last
 *                  observation (Open-Meteo, cached in weather_snapshots for
 *                  1 h; _shared/weather.ts). Only cells of after_rain
 *                  subscribers who can still be prompted today are asked,
 *                  at most MAX_RAIN_CELLS_PER_RUN per run. A cell Open-Meteo
 *                  does not answer, after one retry, is unknown, not dry:
 *                  nothing is cached, no rain prompt goes out, and the run
 *                  answers 502.
 *   golden_hour  — now() ∈ [sunset - 30 min, sunset - 15 min]
 *   lunar_event  — full moon / new moon / eclipse today in user's timezone
 *
 * Required env vars:
 *   SUPABASE_URL                  Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY     Bypasses RLS to read subscriptions
 *   VAPID_PUBLIC_KEY              Base64-URL public key
 *   VAPID_PRIVATE_KEY             Base64-URL EC private key (P-256)
 *   VAPID_SUBJECT                 mailto:owner@rastrum.org or https://rastrum.org
 *   CRON_SECRET                   Header-based gating (X-Cron-Secret)
 *
 * Consent (_shared/push-consent.ts): each push checks its own toggle in
 * Profile → Notifications (after_rain, kairos_golden_hour, lunar_event;
 * the day-3 nudge has key day3_nudge, on unless set false) and quiet
 * hours. A preference that cannot be read means no push (pref_unknown,
 * one function_errors row per run).
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { computeSunset, inGoldenHourPromptWindow, tzLocalDate } from '../_shared/sun.ts';
import { importVapidPrivateKey, sendPushNoPayload, sendPushWithPayload } from '../_shared/web-push.ts';
import { isLunarEventToday } from '../_shared/moon.ts';
import { rainCellKey, rainfallForCells, type RainLookup } from '../_shared/weather.ts';
import { readPoint, type LngLat } from '../_shared/geo.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import { countVerdict, newConsentCounts, pushVerdict, triggerAllowed, type ConsentRow } from '../_shared/push-consent.ts';

interface KairosRow {
  user_id: string;
  kind: string;
  last_sent_at: string | null;
}

interface Day3NudgeUser extends ConsentRow {
  id: string;
  created_at: string;
  observation_count: number;
}

/** The Profile → Notifications push toggle for each kairos kind. */
export const KAIROS_TRIGGER: Record<string, string> = {
  golden_hour: 'kairos_golden_hour',
  after_rain: 'after_rain',
  lunar_event: 'lunar_event',
};

type PayloadSender = typeof sendPushWithPayload;

interface PushSub {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  tz: string;
}

interface LastPointRow {
  observer_id: string;
  /** EWKB hex, as PostgREST returns a geography (read with readPoint) */
  location: unknown;
}

const FALLBACK_LAT = 19.4326;
const FALLBACK_LNG = -99.1332;
const FALLBACK_TZ  = 'America/Mexico_City';
const AFTER_RAIN_THRESHOLD_MM = 5;

// ── Day-3 nudge push payloads ────────────────────────────────────────
function buildDay3Nudge(lang: 'en' | 'es', weatherContext?: string | null): { title: string; body: string; url: string } {
  const weatherLine = weatherContext ? `\n${weatherContext}` : '';
  return lang === 'es'
    ? {
        title: '¡Sal a explorar! 🌿',
        body: `Ya llevas 3 días en Rastrum y aún no has registrado tu primera observación.${weatherLine} ¿Qué hay afuera hoy?`,
        url: '/es/observar/',
      }
    : {
        title: 'Go explore! 🌿',
        body: `You've been on Rastrum for 3 days but haven't logged your first observation yet.${weatherLine} What's out there today?`,
        url: '/en/observe/',
      };
}

// ── Golden-hour pick ─────────────────────────────────────────────────

function pickGoldenHour(params: {
  lat: number;
  lng: number;
  tz: string;
  lastSentAt: string | null;
  now: Date;
}): boolean {
  const { lat, lng, tz, lastSentAt, now } = params;
  const sunset = computeSunset(lat, lng, now);
  if (!sunset) return false;
  if (!inGoldenHourPromptWindow(sunset, now)) return false;
  if (lastSentAt) {
    const sentDate = tzLocalDate(tz, new Date(lastSentAt));
    if (sentDate === tzLocalDate(tz, now)) return false;
  }
  return true;
}

// ── After-rain pick ──────────────────────────────────────────────────

function sentToday(tz: string, lastSentAt: string | null, now: Date): boolean {
  return !!lastSentAt && tzLocalDate(tz, new Date(lastSentAt)) === tzLocalDate(tz, now);
}

/** true / false, or 'unknown' when the cell's rain could not be read this run. */
function pickAfterRain(params: {
  cell: string | null; rain: RainLookup | null; tz: string; lastSentAt: string | null; now: Date;
}): boolean | 'unknown' {
  const { cell, rain, tz, lastSentAt, now } = params;
  if (sentToday(tz, lastSentAt, now)) return false;
  // No observed location: rain at a fallback point says nothing about the user.
  if (!cell) return false;
  const mm = rain?.mm.get(cell);
  if (mm === undefined) return 'unknown';
  return mm >= AFTER_RAIN_THRESHOLD_MM;
}

// ── Lunar event pick ─────────────────────────────────────────────────

function pickLunarEvent(params: {
  tz: string; lastSentAt: string | null; now: Date;
}): 'full' | 'new' | 'eclipse' | null {
  const { tz, lastSentAt, now } = params;
  if (lastSentAt && tzLocalDate(tz, new Date(lastSentAt)) === tzLocalDate(tz, now)) return null;
  return isLunarEventToday(now, tz);
}


export async function handler(
  req: Request,
  deps: { send?: PayloadSender; now?: () => Date; weatherFetch?: typeof fetch; maxCells?: number; retryDelayMs?: number } = {},
): Promise<Response> {
  const sendWithPayload = deps.send ?? sendPushWithPayload;
  const denied = requireCronSecret(req);
  if (denied) return denied;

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
      status: 503, headers: { 'content-type': 'application/json' },
    });
  }

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const now = (deps.now ?? (() => new Date()))();
  const consent = newConsentCounts();

  // ── Day-3 nudge: fire for users who signed up 3 days ago with 0 observations ──
  let day3Sent = 0;
  let day3Candidates = 0;
  let day3RecordErrors = 0;
  // Reads that failed (the run did less than it says) and writes of the
  // per-user cap that failed (the next run could send again): both make the
  // run answer 500, so the ops heartbeat sees it.
  let readErrors = 0;
  let capWriteErrors = 0;
  let cleanupErrors = 0;
  {
    const since4d = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1_000).toISOString();
    const since3d = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1_000).toISOString();

    const { data: day3Users, error: day3UsersErr } = await db
      .from('users')
      .select('id, created_at, observation_count, notification_prefs, timezone')
      .gte('created_at', since4d)
      .lte('created_at', since3d)
      .eq('observation_count', 0)
      .returns<Day3NudgeUser[]>();
    if (day3UsersErr) readErrors++;

    if (day3Users?.length) {
      const day3UserIds = day3Users.map(u => u.id);

      // The nudge is one-time: a day3_nudge row means it was sent (or about
      // to be). The signup window is 24 h and this runs every 15 min, so an
      // unreadable or unwritable record must stop the send, never repeat it.
      const { data: alreadySent, error: alreadySentErr } = await db
        .from('kairos_subscriptions')
        .select('user_id, last_sent_at')
        .eq('kind', 'day3_nudge')
        .in('user_id', day3UserIds)
        .returns<{ user_id: string; last_sent_at: string | null }[]>();

      const sentBefore = new Set<string>((alreadySent ?? []).map((row) => row.user_id));
      if (alreadySentErr) day3RecordErrors++;

      const { data: day3Pushes, error: day3PushesErr } = await db
        .from('push_subscriptions')
        .select('id, user_id, endpoint, p256dh, auth, tz')
        .in('user_id', day3UserIds)
        .returns<PushSub[]>();
      if (day3PushesErr) readErrors++;

      const day3PushesByUser = new Map<string, PushSub[]>();
      for (const p of day3Pushes ?? []) {
        const list = day3PushesByUser.get(p.user_id) ?? [];
        list.push(p);
        day3PushesByUser.set(p.user_id, list);
      }

      const privateKey = await importVapidPrivateKey(vapidPriv, vapidPub);

      for (const user of alreadySentErr ? [] : day3Users) {
        if (sentBefore.has(user.id)) continue;
        const pushes = day3PushesByUser.get(user.id);
        if (!pushes?.length) continue;

        day3Candidates++;

        const day3Verdict = await pushVerdict(db, user.id, 'day3_nudge', user, pushes[0].tz, now);
        countVerdict(consent, day3Verdict);
        if (day3Verdict !== 'send') continue;

        // Enrich with golden-hour / weather context if available.
        const tz = pushes[0].tz || FALLBACK_TZ;
        let weatherContext: string | null = null;
        try {
          const sunset = computeSunset(FALLBACK_LAT, FALLBACK_LNG, now);
          if (sunset && inGoldenHourPromptWindow(sunset, now)) {
            weatherContext = tz.startsWith('America') ? 'La luz dorada está perfecta ahora. ☀️' : 'The golden hour light is perfect right now. ☀️';
          }
        } catch { /* weather enrichment is best-effort */ }

        const lang = tz.startsWith('America') ? 'es' : 'en';
        const payload = buildDay3Nudge(lang, weatherContext);

        // Record first: if the record can't be written, the next run (15 min
        // later) would send again, so don't send at all.
        const iso = now.toISOString();
        const { error: recordErr } = await db.from('kairos_subscriptions').upsert(
          { user_id: user.id, kind: 'day3_nudge', opt_in: false, last_sent_at: iso, updated_at: iso },
          { onConflict: 'user_id,kind' },
        );
        if (recordErr) { day3RecordErrors++; continue; }

        for (const p of pushes) {
          try {
            const r = await sendWithPayload(
              p.endpoint, privateKey, vapidPub, vapidSubject,
              p.p256dh, p.auth, payload,
            );
            if (r.ok) day3Sent++;
            else if (r.status === 404 || r.status === 410) {
              const { error: goneErr } = await db.from('push_subscriptions').delete().eq('id', p.id);
              if (goneErr) cleanupErrors++;
            }
          } catch { /* best effort */ }
        }
      }
    }
  }

  async function reportUnknown() {
    if (consent.pref_unknown > 0) {
      await recordFunctionError('kairos-fire', 'pref_unknown', { severity: 'warn', context: { count: consent.pref_unknown } });
    }
    if (day3RecordErrors > 0) {
      await recordFunctionError('kairos-fire', 'day3_record_failed', { severity: 'error', context: { count: day3RecordErrors } });
    }
    if (readErrors > 0) {
      await recordFunctionError('kairos-fire', 'read_failed', { severity: 'error', context: { count: readErrors } });
    }
    if (capWriteErrors > 0) {
      await recordFunctionError('kairos-fire', 'last_sent_write_failed', { severity: 'error', context: { count: capWriteErrors } });
    }
    if (cleanupErrors > 0) {
      await recordFunctionError('kairos-fire', 'stale_push_delete_failed', { severity: 'warn', context: { count: cleanupErrors } });
    }
  }

  const { data: subs, error: subsErr } = await db
    .from('kairos_subscriptions')
    .select('user_id, kind, last_sent_at')
    .in('kind', ['golden_hour', 'after_rain', 'lunar_event'])
    .eq('opt_in', true)
    .returns<KairosRow[]>();
  if (subsErr) {
    await reportUnknown();
    return new Response(JSON.stringify({ error: subsErr.message }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }
  if (!subs?.length) {
    await reportUnknown();
    return new Response(JSON.stringify({ sent: 0, candidates: 0, day3_sent: day3Sent, day3_candidates: day3Candidates, day3_record_errors: day3RecordErrors, read_errors: readErrors, ...consent }), {
      status: readErrors > 0 ? 500 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  const userIds = [...new Set(subs.map(s => s.user_id))];

  // Preferences for the consent check. A failed read leaves rows missing,
  // which pushVerdict treats as unknown: no push.
  const { data: consentRows, error: consentErr } = await db
    .from('users')
    .select('id, notification_prefs, timezone')
    .in('id', userIds)
    .returns<Array<{ id: string } & ConsentRow>>();
  if (consentErr) readErrors++;
  const consentByUser = new Map<string, ConsentRow>((consentRows ?? []).map(u => [u.id, u]));

  const { data: pushes, error: pushesErr } = await db
    .from('push_subscriptions')
    .select('id, user_id, endpoint, p256dh, auth, tz')
    .in('user_id', userIds)
    .returns<PushSub[]>();
  if (pushesErr) readErrors++;
  const pushesByUser = new Map<string, PushSub[]>();
  (pushes ?? []).forEach(p => {
    const list = pushesByUser.get(p.user_id) ?? [];
    list.push(p);
    pushesByUser.set(p.user_id, list);
  });

  // One latest located observation per subscriber, however many there are.
  const { data: lastPoints, error: lastPointsErr } = await db
    .rpc('kairos_last_points', { p_user_ids: userIds })
    .returns<LastPointRow[]>();
  const lastPointByUser = new Map<string, LngLat>();
  for (const row of lastPoints ?? []) {
    const p = readPoint(row.location);
    if (p) lastPointByUser.set(row.observer_id, p);
  }

  const privateKey = await importVapidPrivateKey(vapidPriv, vapidPub);

  const lastSentByUser = new Map<string, string | null>();
  // The latest send across a user's kinds: the 1/day cap is shared.
  for (const sub of subs) {
    const prev = lastSentByUser.get(sub.user_id) ?? null;
    lastSentByUser.set(sub.user_id, sub.last_sent_at && (!prev || sub.last_sent_at > prev) ? sub.last_sent_at : prev);
  }
  const cellOf = (userId: string): string | null => {
    const p = lastPointByUser.get(userId);
    return p ? rainCellKey(p) : null;
  };
  // Rain is asked only for cells where an answer could produce a prompt today.
  // Nor for people who turned the after-rain push off: their toggle is read
  // here once and handed to pushVerdict below.
  const rainCandidates = subs.filter((sub) => {
    if (sub.kind !== 'after_rain') return false;
    const userPushes = pushesByUser.get(sub.user_id);
    if (!userPushes?.length || !cellOf(sub.user_id)) return false;
    return !sentToday(userPushes[0].tz || FALLBACK_TZ, lastSentByUser.get(sub.user_id) ?? null, now);
  });
  // 10 reads at a time: one per candidate, not one round trip after another.
  const afterRainAllowed = new Map<string, boolean | null>();
  for (let i = 0; i < rainCandidates.length; i += 10) {
    const chunk = rainCandidates.slice(i, i + 10);
    const answers = await Promise.all(chunk.map((s) => triggerAllowed(db, s.user_id, KAIROS_TRIGGER.after_rain)));
    chunk.forEach((s, j) => afterRainAllowed.set(s.user_id, answers[j]));
  }
  const rainCells = new Set<string>();
  for (const sub of rainCandidates) {
    if (afterRainAllowed.get(sub.user_id) === false) { consent.pref_off++; continue; }
    rainCells.add(cellOf(sub.user_id)!);
  }
  const rain = await rainfallForCells(db, [...rainCells], now, { fetchImpl: deps.weatherFetch, maxCells: deps.maxCells, retryDelayMs: deps.retryDelayMs });

  // Group by user_id: after_rain has priority over golden_hour in 1/day cap.
  const subsByUser = new Map<string, KairosRow[]>();
  for (const sub of subs) {
    const list = subsByUser.get(sub.user_id) ?? [];
    list.push(sub);
    subsByUser.set(sub.user_id, list);
  }

  let sent = 0, candidates = 0, errored = 0, rainUnknown = 0;

  for (const [userId, userSubs] of subsByUser) {
    const userPushes = pushesByUser.get(userId);
    if (!userPushes?.length) continue;

    const point = lastPointByUser.get(userId);
    const lat = point ? point.lat : FALLBACK_LAT;
    const lng = point ? point.lng : FALLBACK_LNG;
    const tz = userPushes[0].tz || FALLBACK_TZ;

    const lastSentAt = lastSentByUser.get(userId) ?? null;

    // After_rain takes priority over golden_hour.
    const afterRainSub = afterRainAllowed.get(userId) === false ? undefined : userSubs.find(s => s.kind === 'after_rain');
    const lunarSub = userSubs.find(s => s.kind === 'lunar_event');
    const goldenHourSub = userSubs.find(s => s.kind === 'golden_hour');

    // Rain that could not be read is counted and reported, never cached as
    // dry; the lower kinds still go ahead (golden hour has one run a day).
    if (afterRainSub && pickAfterRain({ cell: cellOf(userId), rain, tz, lastSentAt, now }) === 'unknown') {
      rainUnknown++;
    }
    // Highest-priority kind whose conditions hold AND whose toggle is on: a
    // kind turned off in Profile → Notifications falls through to the next.
    // Quiet hours and an unreadable preference stop the user's push.
    const order: Array<[string, KairosRow | undefined, () => Promise<boolean> | boolean]> = [
      ['after_rain', afterRainSub, () => pickAfterRain({ cell: cellOf(userId), rain, tz, lastSentAt, now }) === true],
      ['lunar_event', lunarSub, () => pickLunarEvent({ tz, lastSentAt, now }) !== null],
      ['golden_hour', goldenHourSub, () => pickGoldenHour({ lat, lng, tz, lastSentAt, now })],
    ];
    let firedKind: string | null = null;
    let due = false;
    for (const [kind, sub, pick] of order) {
      if (!sub || !(await pick())) continue;
      due = true;
      // The raw device tz: pushVerdict falls back to users.timezone itself.
      const verdict = await pushVerdict(db, userId, KAIROS_TRIGGER[kind], consentByUser.get(userId), userPushes[0].tz, now,
        kind === 'after_rain' ? afterRainAllowed.get(userId) : undefined);
      if (verdict === 'send') { firedKind = kind; break; }
      countVerdict(consent, verdict);
      if (verdict !== 'off') break;
    }
    if (due) candidates++;
    if (!firedKind) continue;

    let anySuccess = false;

    // Determine the push payload to send for this trigger.
    const kairosPayload = firedKind === 'golden_hour'
      ? (tz.startsWith('America')
          ? { title: 'Atardecer en ~30 min', body: 'Buena hora para aves y polinizadores. ¿20 min de caminata?', url: '/es/observar/' }
          : { title: 'Sunset in ~30 min', body: 'Good time for birds and pollinators. 20-min walk?', url: '/en/observe/' })
      : firedKind === 'after_rain'
      ? (tz.startsWith('America')
          ? { title: 'Después de la lluvia 🌿', body: '¿Saliste a ver qué emergió?', url: '/es/observar/' }
          : { title: 'After the rain 🌿', body: 'Time to see what emerged.', url: '/en/observe/' })
      : (tz.startsWith('America')
          ? { title: 'Evento lunar esta noche 🌕', body: '¿Qué está activo en la oscuridad?', url: '/es/observar/' }
          : { title: 'Lunar event tonight 🌕', body: "What's active in the dark?", url: '/en/observe/' });

    for (const p of userPushes) {
      try {
        const r = await sendWithPayload(
          p.endpoint, privateKey, vapidPub, vapidSubject,
          p.p256dh, p.auth, kairosPayload,
        );
        if (r.ok) { sent++; anySuccess = true; }
        else if (r.status === 404 || r.status === 410) {
          const { error: goneErr } = await db.from('push_subscriptions').delete().eq('id', p.id);
          if (goneErr) cleanupErrors++;
        } else { errored++; }
      } catch { errored++; }
    }

    if (anySuccess) {
      const iso = now.toISOString();
      // Update last_sent_at on all opted-in kinds for this user (shared cap).
      for (const s of userSubs) {
        const { error: capErr } = await db.from('kairos_subscriptions')
          .update({ last_sent_at: iso, updated_at: iso })
          .eq('user_id', userId)
          .eq('kind', s.kind);
        if (capErr) capWriteErrors++;
      }
    }
  }

  await reportUnknown();
  if (rain.failed > 0) {
    await recordFunctionError('kairos-fire', 'weather_fetch_failed', { severity: 'error', context: { cells: rain.failed } });
  }
  if (rain.capped > 0) {
    await recordFunctionError('kairos-fire', 'rain_cells_capped', { severity: 'warn', context: { cells: rain.capped } });
  }
  if (lastPointsErr) {
    await recordFunctionError('kairos-fire', 'last_points_failed', { severity: 'error', context: { users: userIds.length } });
  }
  if (rain.cacheErrors > 0) {
    await recordFunctionError('kairos-fire', 'weather_cache_failed', { severity: 'warn', context: { count: rain.cacheErrors } });
  }

  const weather = {
    rain_cells: rainCells.size, rain_cached: rain.cached, rain_fetched: rain.fetched,
    rain_failed: rain.failed, rain_capped: rain.capped, rain_unknown: rainUnknown,
    weather_cache_errors: rain.cacheErrors,
  };
  // 502 when Open-Meteo failed: the ops heartbeat alerts on non-2xx, and a
  // failed read must not pass for a dry day.
  return new Response(JSON.stringify({ sent, candidates, errored, total: subs.length, day3_sent: day3Sent, day3_candidates: day3Candidates, day3_record_errors: day3RecordErrors, read_errors: readErrors, last_sent_write_errors: capWriteErrors, ...weather, ...consent }), {
    status: rain.failed > 0 ? 502 : readErrors > 0 || capWriteErrors > 0 ? 500 : 200,
    headers: { 'content-type': 'application/json' },
  });
}

serve(withErrorReporting('kairos-fire', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

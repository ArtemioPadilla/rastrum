/**
 * weekly-expert-lottery — Principle of Reciprocity (Fogg ch. 5, p. 108).
 *
 * Weekly thank-you draw (cron 'weekly-validator-thanks', Mondays). Picks one
 * random active validator and records it: a ledger row, a delta-0
 * expert_id_lottery_win karma event and an inbox notification that thanks
 * them. Recognition only: there is no prize and nothing to claim
 * (weekly_validator_rewards.claimed_at stays unused). The copy says how the
 * draw works and among how many people, and promises nothing.
 *
 *   - Notification preference: users.notification_prefs.inbox.validator_thanks
 *     = false turns the inbox note off (Profile → Notifications); the ledger
 *     and the karma event are still written. If the preference cannot be
 *     read, no note is sent.
 *   - No public list of winners: RLS lets each person read only their own
 *     ledger and karma rows, and the response carries no user id.
 *   - Off switch: Edge Function secret WEEKLY_THANKS_DISABLED=true.
 *     Runbook: docs/runbooks/weekly-validator-thanks.md.
 *
 *   - Active validator: ≥3 consensus_win karma events in the last 7 days.
 *     recompute_consensus writes one for every voter who agreed when an
 *     observation became research grade, with a server timestamp, so the
 *     count cannot be forged or backdated from the client (vote rows'
 *     validated_at can). Banned (active user_bans) and merged-away
 *     (deleted_merged_ username) accounts are skipped.
 *   - One winner per ISO week, enforced by a unique index on week_iso
 *     (weekly_validator_rewards_one_per_week); a 23505 means another run won.
 *     If this week already has a winner, a run only completes whatever part
 *     of that award is missing (karma, notification). Without the index (it
 *     is skipped when old duplicates exist) the earliest row by server time
 *     wins and a later one removes itself.
 *   - Last week's winner is excluded, unless nobody else is eligible.
 *   - Every write is checked; a failure is a function_errors row and a 500.
 *   - The response carries no user id.
 *
 * Issue #734.
 */
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';

const FN = 'weekly-expert-lottery';
export const MIN_VALIDATIONS = 3;
const PAGE = 1000;

/** ISO-8601 week of `d` in UTC, e.g. "2026-W51". */
export function isoWeek(d: Date): string {
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  thursday.setUTCDate(thursday.getUTCDate() - ((thursday.getUTCDay() + 6) % 7) + 3);
  // The week belongs to the year of its Thursday; count that Thursday's day of year.
  const dayOfYear = Math.round((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000);
  const week = 1 + Math.floor(dayOfYear / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function previousIsoWeek(d: Date): string {
  return isoWeek(new Date(d.getTime() - 7 * 86_400_000));
}

/** Validators with at least `min` accepted validations. */
export function eligibleValidators(rows: Array<{ validated_by: string | null }>, min = MIN_VALIDATIONS): string[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.validated_by) counts.set(r.validated_by, (counts.get(r.validated_by) ?? 0) + 1);
  }
  return [...counts].filter(([, c]) => c >= min).map(([uid]) => uid).sort();
}

/** Uniform in [0, 1) from the platform CSPRNG, so the draw is not
 *  predictable from Math.random's state. */
export function secureRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 2 ** 32;
}

/** Pick a winner, skipping last week's winners unless nobody else is left. */
/** Who is in this week's draw: the eligible minus last week's winners,
 *  unless that leaves nobody. */
export function drawPool(eligible: string[], lastWeek: string[]): string[] {
  const fresh = eligible.filter((u) => !lastWeek.includes(u));
  return fresh.length > 0 ? fresh : eligible;
}

export function chooseWinner(eligible: string[], lastWeek: string[], rand: () => number = secureRandom): string | null {
  if (eligible.length === 0) return null;
  const pool = drawPool(eligible, lastWeek);
  return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function fail(code: string, err?: unknown): Promise<Response> {
  await recordFunctionError(FN, code, { severity: 'error', err: err ? String((err as { message?: string }).message ?? err) : undefined });
  return json({ error: code }, 500);
}

/** Monday 00:00 UTC of the ISO week containing `d`. */
export function isoWeekStart(d: Date): Date {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
}


/** Where the note links: the validator's own profile, in their language. */
export function ctaFor(lang: string | null | undefined): string {
  return lang === 'en' ? '/en/profile/' : '/es/perfil/';
}

/** The note's text. Thanks, explains the draw, promises nothing.
 *  `pool` is how many validators were in this week's draw, when known. */
export function thanksCopy(pool: number | null): { title_en: string; title_es: string; body_en: string; body_es: string } {
  const n = pool !== null && pool > 0 ? pool : null;
  return {
    title_en: 'Thank you for your validations',
    title_es: 'Gracias por tus validaciones',
    body_en: 'Each week we draw one validator at random among those with '
      + `${MIN_VALIDATIONS} or more accepted IDs in the last 7 days, to say thank you. `
      + (n ? `This week you were drawn among ${n}. ` : 'This week it was you. ')
      + 'No action needed.',
    body_es: 'Cada semana sorteamos a una persona al azar entre quienes tuvieron '
      + `${MIN_VALIDATIONS} o más identificaciones aceptadas en los últimos 7 días, para darle las gracias. `
      + (n ? `Esta semana saliste entre ${n}. ` : 'Esta semana te tocó a ti. ')
      + 'No tienes que hacer nada.',
  };
}

/** Did the user turn this note off? Missing keys mean on (opt-out model). */
export function thanksAllowed(prefs: unknown): boolean {
  const inbox = (prefs as { inbox?: Record<string, unknown> } | null | undefined)?.inbox;
  return !(inbox && inbox.validator_thanks === false);
}

// deno-lint-ignore no-explicit-any
type Db = any;

/** Write whatever part of the award for `winner` this week is missing
 *  (karma event, notification). Returns an error code or null. */
async function completeAward(db: Db, winner: string, weekStart: Date, pool: number | null): Promise<{ error: string | null; wrote: string[] }> {
  const wrote: string[] = [];
  const since = weekStart.toISOString();

  const { count: karmaCount, error: karmaReadErr } = await db.from('karma_events')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', winner).eq('reason', 'expert_id_lottery_win').gte('created_at', since);
  if (karmaReadErr || typeof karmaCount !== 'number') return { error: 'karma_read_failed', wrote };
  if (karmaCount === 0) {
    const { error } = await db.from('karma_events')
      .insert({ user_id: winner, delta: 0, reason: 'expert_id_lottery_win' });
    if (error) return { error: 'karma_insert_failed', wrote };
    wrote.push('karma');
  }

  const { count: notifCount, error: notifReadErr } = await db.from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', winner).eq('kind', 'expert_id_lottery_win').gte('created_at', since);
  if (notifReadErr || typeof notifCount !== 'number') return { error: 'notification_read_failed', wrote };
  if (notifCount === 0) {
    const { data: u, error: userErr } = await db.from('users')
      .select('preferred_lang, notification_prefs').eq('id', winner).maybeSingle();
    if (userErr) {
      // Without the preference we cannot know the note is wanted: skip it
      // (the award itself stands) and say so.
      await recordFunctionError(FN, 'prefs_read_failed', { severity: 'warn' });
      wrote.push('notification_skipped');
      return { error: null, wrote };
    }
    if (!thanksAllowed(u?.notification_prefs)) {
      wrote.push('notification_off');
      return { error: null, wrote };
    }
    const { error } = await db.from('notifications').insert({
      user_id: winner,
      kind: 'expert_id_lottery_win',
      payload: { ...thanksCopy(pool), pool: pool ?? null, cta_url: ctaFor(u?.preferred_lang) },
    });
    if (error) return { error: 'notification_insert_failed', wrote };
    wrote.push('notification');
  }
  return { error: null, wrote };
}

export async function handler(req: Request, now: () => Date = () => new Date()): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  // Operator off switch (Edge Function secret): db-apply would re-create an
  // unscheduled cron job, a secret survives it.
  if (Deno.env.get('WEEKLY_THANKS_DISABLED') === 'true') return json({ awarded: false, reason: 'disabled' });

  const url  = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  const db: Db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  const at = now();
  const week = isoWeek(at);
  const weekStart = isoWeekStart(at);

  // 1. This week already has a winner: finish any part of the award that a
  //    failed run left out, award nobody new.
  const { data: existing, error: existingErr } = await db.from('weekly_validator_rewards')
    .select('user_id, awarded_at').eq('week_iso', week)
    .order('awarded_at', { ascending: true }).order('user_id', { ascending: true });
  if (existingErr) return fail('ledger_read_failed', existingErr);
  if ((existing ?? []).length > 0) {
    const done = await completeAward(db, existing[0].user_id, weekStart, null);
    if (done.error) return fail(done.error);
    return json({ awarded: false, reason: 'already_awarded', week, completed: done.wrote });
  }

  // 2. Accepted validations in the last 7 days: consensus_win karma events,
  //    written by recompute_consensus with a server timestamp.
  const since = new Date(at.getTime() - 7 * 86_400_000).toISOString();
  const wins: Array<{ validated_by: string }> = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('karma_events')
      .select('user_id')
      .eq('reason', 'consensus_win')
      .gte('created_at', since)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return fail('candidate_query_failed', error);
    for (const r of data ?? []) wins.push({ validated_by: r.user_id });
    if ((data ?? []).length < PAGE) break;
  }
  let eligible = eligibleValidators(wins);

  // 3. No banned or merged-away accounts.
  if (eligible.length > 0) {
    const { data: active, error: usersErr } = await db.from('users')
      .select('id').in('id', eligible)
      .or('username.is.null,username.not.like.deleted_merged_*');
    if (usersErr) return fail('candidate_query_failed', usersErr);
    const { data: bans, error: bansErr } = await db.from('user_bans')
      .select('user_id, expires_at').in('user_id', eligible).is('revoked_at', null);
    if (bansErr) return fail('candidate_query_failed', bansErr);
    const banned = new Set((bans ?? [])
      .filter((b: { expires_at: string | null }) => !b.expires_at || Date.parse(b.expires_at) > at.getTime())
      .map((b: { user_id: string }) => b.user_id));
    const alive = new Set((active ?? []).map((u: { id: string }) => u.id));
    eligible = eligible.filter((u) => alive.has(u) && !banned.has(u));
  }
  if (eligible.length === 0) return json({ awarded: false, reason: 'no_eligible_validators', week });

  // 4. Last week's winner(s).
  const { data: lastRows, error: lastErr } = await db.from('weekly_validator_rewards')
    .select('user_id').eq('week_iso', previousIsoWeek(at));
  if (lastErr) return fail('ledger_read_failed', lastErr);
  const lastWeek = (lastRows ?? []).map((r: { user_id: string }) => r.user_id);

  const winner = chooseWinner(eligible, lastWeek);
  if (!winner) return json({ awarded: false, reason: 'no_eligible_validators', week });

  // 5. Ledger row, then make sure it is the only one this week: two
  //    overlapping runs can both pass step 1 (the UNIQUE key is
  //    (week_iso, user_id)). The earliest row wins; a later one removes itself.
  // awarded_at is left to the database (server time) so the tie-break
  // below orders by when rows were really written.
  const { error: ledgerErr } = await db.from('weekly_validator_rewards')
    .insert({ week_iso: week, user_id: winner });
  if (ledgerErr && (ledgerErr as { code?: string }).code === '23505') {
    return json({ awarded: false, reason: 'already_awarded', week });
  }
  if (ledgerErr) return fail('ledger_insert_failed', ledgerErr);
  const { data: rowsNow, error: rowsErr } = await db.from('weekly_validator_rewards')
    .select('user_id, awarded_at').eq('week_iso', week)
    .order('awarded_at', { ascending: true }).order('user_id', { ascending: true });
  if (rowsErr) return fail('ledger_read_failed', rowsErr);
  if ((rowsNow ?? []).length > 0 && rowsNow[0].user_id !== winner) {
    const { error: delErr } = await db.from('weekly_validator_rewards').delete().eq('week_iso', week).eq('user_id', winner);
    if (delErr) return fail('ledger_delete_failed', delErr);
    return json({ awarded: false, reason: 'already_awarded', week });
  }

  // 6. Karma event and notification (a rerun completes them if this fails).
  // The people actually in the draw: chooseWinner skips last week's winner
  // unless nobody else is eligible.
  const pool = drawPool(eligible, lastWeek).length;
  const done = await completeAward(db, winner, weekStart, pool);
  if (done.error) return fail(done.error);

  return json({ awarded: true, week, eligible: eligible.length, pool, excluded_last_week: lastWeek.length, completed: done.wrote });
}

serve(withErrorReporting('weekly-expert-lottery', (req) => handler(req)));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

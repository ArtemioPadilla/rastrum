/**
 * weekly-expert-lottery — Principle of Reciprocity (Fogg ch. 5, p. 108).
 *
 * Weekly (not scheduled yet: see the PR that added this header). Picks one
 * random active validator and awards them an expert_id_lottery_win karma
 * event plus a notification.
 *
 *   - Active validator: ≥3 community votes (is_primary=false) cast in the
 *     last 7 days that agree with a research-grade primary identification.
 *     Banned (active user_bans) and deleted accounts are skipped.
 *   - One winner per ISO week. If this week already has a ledger row, the
 *     run only completes whatever part of that award is missing (karma,
 *     notification). Two overlapping runs resolve to the earliest ledger
 *     row; the later one removes its own row.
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

/** Pick a winner, skipping last week's winners unless nobody else is left. */
export function chooseWinner(eligible: string[], lastWeek: string[], rand: () => number = Math.random): string | null {
  if (eligible.length === 0) return null;
  const fresh = eligible.filter((u) => !lastWeek.includes(u));
  const pool = fresh.length > 0 ? fresh : eligible;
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

export interface Vote { validated_by: string; observation_id: string; taxon_id: string | null }

/** A vote is accepted when its observation's primary identification is
 *  research grade with the same taxon. Votes are is_primary=false rows and
 *  never carry is_research_grade themselves. */
export function acceptedVotes(votes: Vote[], rgTaxonByObservation: Map<string, string | null>): Array<{ validated_by: string }> {
  return votes.filter((v) => v.taxon_id !== null && rgTaxonByObservation.get(v.observation_id) === v.taxon_id);
}

/** Where the notification sends the winner: their observations, in their language. */
export function ctaFor(lang: string | null | undefined): string {
  return lang === 'en' ? '/en/profile/observations/' : '/es/perfil/observaciones/';
}

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const NOTIFICATION = {
  title_es: '¡Ganaste un ID experto gratis! 🎉',
  title_en: 'You won a free expert ID! 🎉',
  body_es:  'Como agradecimiento por tu labor de validación esta semana, te regalamos un ID experto gratuito. Elige una observación tuya para que sea identificada por un experto.',
  body_en:  'As a thank-you for your validation work this week, you have received one free expert ID. Choose one of your observations to have it identified by an expert.',
};

// deno-lint-ignore no-explicit-any
type Db = any;

/** Write whatever part of the award for `winner` this week is missing
 *  (karma event, notification). Returns an error code or null. */
async function completeAward(db: Db, winner: string, weekStart: Date): Promise<{ error: string | null; wrote: string[] }> {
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
    const { data: u } = await db.from('users').select('preferred_language').eq('id', winner).maybeSingle();
    const { error } = await db.from('notifications').insert({
      user_id: winner,
      kind: 'expert_id_lottery_win',
      payload: { ...NOTIFICATION, cta_url: ctaFor(u?.preferred_language) },
    });
    if (error) return { error: 'notification_insert_failed', wrote };
    wrote.push('notification');
  }
  return { error: null, wrote };
}

export async function handler(req: Request, now: () => Date = () => new Date()): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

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
    const done = await completeAward(db, existing[0].user_id, weekStart);
    if (done.error) return fail(done.error);
    return json({ awarded: false, reason: 'already_awarded', week, completed: done.wrote });
  }

  // 2. Community votes cast in the last 7 days...
  const since = new Date(at.getTime() - 7 * 86_400_000).toISOString();
  const votes: Vote[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('identifications')
      .select('validated_by, observation_id, taxon_id')
      .eq('source', 'human')
      .eq('is_primary', false)
      .not('validated_by', 'is', null)
      .gte('validated_at', since)
      .order('validated_at', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return fail('candidate_query_failed', error);
    votes.push(...(data ?? []));
    if ((data ?? []).length < PAGE) break;
  }
  // ...that agree with a research-grade primary identification.
  const rg = new Map<string, string | null>();
  for (const ids of chunks([...new Set(votes.map((v) => v.observation_id))], 100)) {
    const { data, error } = await db.from('identifications')
      .select('observation_id, taxon_id')
      .in('observation_id', ids)
      .eq('is_primary', true)
      .eq('is_research_grade', true);
    if (error) return fail('candidate_query_failed', error);
    for (const r of data ?? []) rg.set(r.observation_id, r.taxon_id);
  }
  let eligible = eligibleValidators(acceptedVotes(votes, rg));

  // 3. No banned or deleted accounts.
  if (eligible.length > 0) {
    const { data: active, error: usersErr } = await db.from('users')
      .select('id').in('id', eligible).is('deleted_at', null);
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
  const { error: ledgerErr } = await db.from('weekly_validator_rewards')
    .insert({ week_iso: week, user_id: winner, awarded_at: at.toISOString() });
  if (ledgerErr) return fail('ledger_insert_failed', ledgerErr);
  const { data: rowsNow, error: rowsErr } = await db.from('weekly_validator_rewards')
    .select('user_id, awarded_at').eq('week_iso', week)
    .order('awarded_at', { ascending: true }).order('user_id', { ascending: true });
  if (rowsErr) return fail('ledger_read_failed', rowsErr);
  if ((rowsNow ?? []).length > 0 && rowsNow[0].user_id !== winner) {
    await db.from('weekly_validator_rewards').delete().eq('week_iso', week).eq('user_id', winner);
    return json({ awarded: false, reason: 'already_awarded', week });
  }

  // 6. Karma event and notification (a rerun completes them if this fails).
  const done = await completeAward(db, winner, weekStart);
  if (done.error) return fail(done.error);

  return json({ awarded: true, week, eligible: eligible.length, excluded_last_week: lastWeek.length });
}

serve(withErrorReporting('weekly-expert-lottery', (req) => handler(req)));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

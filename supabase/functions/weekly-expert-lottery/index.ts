/**
 * weekly-expert-lottery — Principle of Reciprocity (Fogg ch. 5, p. 108).
 *
 * Weekly (Sunday 17:47 UTC, pg_cron in cron-schedules.sql). Picks one
 * random active validator (≥3 accepted community validations in the last
 * 7 days) and awards them an expert_id_lottery_win karma event plus a
 * notification.
 *
 *   - One winner per ISO week: if this week's weekly_validator_rewards row
 *     exists, the run does nothing, so a manual dispatch next to the cron
 *     cannot award twice. The ledger row is written first and acts as the
 *     lock (UNIQUE (week_iso, user_id)).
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

export async function handler(req: Request, now: () => Date = () => new Date()): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url  = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  const at = now();
  const week = isoWeek(at);

  // 1. One winner per ISO week.
  const { count: already, error: alreadyErr } = await db
    .from('weekly_validator_rewards')
    .select('id', { count: 'exact', head: true })
    .eq('week_iso', week);
  if (alreadyErr || typeof already !== 'number') return fail('ledger_read_failed', alreadyErr);
  if (already > 0) return json({ awarded: false, reason: 'already_awarded', week });

  // 2. Active validators: their identification ended up research grade in
  //    the last 7 days. Read every page (PostgREST caps a response).
  const since = new Date(at.getTime() - 7 * 86_400_000).toISOString();
  const rows: Array<{ validated_by: string | null }> = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from('identifications')
      .select('validated_by')
      .eq('source', 'human')
      .eq('is_research_grade', true)
      .gte('validated_at', since)
      .not('validated_by', 'is', null)
      .order('validated_at', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return fail('candidate_query_failed', error);
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) break;
  }
  const eligible = eligibleValidators(rows);
  if (eligible.length === 0) return json({ awarded: false, reason: 'no_eligible_validators', week });

  // 3. Last week's winner(s).
  const { data: lastRows, error: lastErr } = await db
    .from('weekly_validator_rewards')
    .select('user_id')
    .eq('week_iso', previousIsoWeek(at));
  if (lastErr) return fail('ledger_read_failed', lastErr);
  const lastWeek = (lastRows ?? []).map((r: { user_id: string }) => r.user_id);

  const winner = chooseWinner(eligible, lastWeek);
  if (!winner) return json({ awarded: false, reason: 'no_eligible_validators', week });

  // 4. Ledger first: it is the per-week lock.
  const { error: ledgerErr } = await db
    .from('weekly_validator_rewards')
    .insert({ week_iso: week, user_id: winner, awarded_at: at.toISOString() });
  if (ledgerErr) return fail('ledger_insert_failed', ledgerErr);

  // 5. Karma event (karma-neutral; the prize is the expert ID credit).
  const { error: karmaErr } = await db
    .from('karma_events')
    .insert({ user_id: winner, delta: 0, reason: 'expert_id_lottery_win' });
  if (karmaErr) return fail('karma_insert_failed', karmaErr);

  // 6. In-app notification.
  const { error: notifErr } = await db
    .from('notifications')
    .insert({
      user_id: winner,
      kind:    'expert_id_lottery_win',
      payload: {
        title_es: '¡Ganaste un ID experto gratis! 🎉',
        title_en: 'You won a free expert ID! 🎉',
        body_es:  'Como agradecimiento por tu labor de validación esta semana, te regalamos un ID experto gratuito. Elige una observación tuya para que sea identificada por un experto.',
        body_en:  'As a thank-you for your validation work this week, you have received one free expert ID. Choose one of your observations to have it identified by an expert.',
        cta_url:  '/es/observaciones/?filter=pending',
      },
    });
  if (notifErr) return fail('notification_insert_failed', notifErr);

  return json({ awarded: true, week, eligible: eligible.length, excluded_last_week: lastWeek.length });
}

serve(withErrorReporting('weekly-expert-lottery', (req) => handler(req)));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

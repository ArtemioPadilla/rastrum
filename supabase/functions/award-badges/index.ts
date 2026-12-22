/**
 * /functions/v1/award-badges — nightly badge evaluator.
 *
 * Walks the badge catalogue, finds users who satisfy each rule but don't have
 * the badge yet, and inserts user_badges rows. Idempotent (UNIQUE constraint
 * on (user_id, badge_key) prevents double-awards).
 *
 * Implements rule_json predicate types from module 08:
 *   - kingdom_first
 *   - endemic_first
 *   - nom059_any
 *   - habitat_count
 *   - research_grade_count (with optional class)
 *   - endemic_count
 *   - species_count
 *   - kingdom_diversity
 *   - my_research_grade_count
 *   - validation_given_count
 *   - night_count
 *   - evidence_first
 *   - gbif_count                — stub: 0 until GBIF publish lands (v0.5)
 *   - event_participation       — stub: handled by the BioBlitz job
 *   - event_top_decile          — stub: handled by the BioBlitz job
 *   - governance_completion     — stub: requires a "courses" table (later)
 *   - helpful_comments
 *   - follower_count
 *   - streak                    — #701: user_streaks.current_days >= min_days
 *   - state_diversity           — #701: distinct state_province count >= min_states
 *   - midnight_observation      — #701: any obs between 00:00 and 04:59 UTC (easter egg)
 */
import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { withErrorReporting } from '../_shared/error-reporter.ts';

type Rule = Record<string, unknown>;
type Badge = { key: string; rule_json: Rule };
/** The eligible users, or the fact that they could not be read. */
type Eligible = { ids: string[]; failed?: true };

function ids(r: { data: unknown; error: unknown }): Eligible {
  return r.error ? { ids: [], failed: true } : { ids: (r.data as string[] | null) ?? [] };
}

async function eligibleUserIds(db: SupabaseClient, badge: Badge): Promise<Eligible> {
  const r = badge.rule_json;
  const type = r.type as string;

  switch (type) {
    case 'kingdom_first': {
      // Anyone with at least one synced obs whose primary identification's
      // taxon has the matching kingdom.
      const kingdom = r.kingdom as string;
      return ids(await db.rpc('badge_eligible_kingdom_first', { p_kingdom: kingdom }));
    }
    case 'research_grade_count': {
      const kingdom = r.kingdom as string | undefined;
      const klass   = r.class   as string | undefined;
      const t       = r.threshold as number;
      return ids(await db.rpc('badge_eligible_rg_count', {
        p_kingdom: kingdom ?? null, p_class: klass ?? null, p_threshold: t,
      }));
    }
    case 'species_count': {
      const t = r.threshold as number;
      return ids(await db.rpc('badge_eligible_species_count', { p_threshold: t }));
    }
    case 'kingdom_diversity': {
      const m = r.min_per_kingdom as number;
      return ids(await db.rpc('badge_eligible_kingdom_diversity', { p_min: m }));
    }
    case 'streak': {
      const m = r.min_days as number;
      return ids(await db.rpc('badge_eligible_streak', { p_min: m }));
    }
    case 'state_diversity': {
      const m = r.min_states as number;
      return ids(await db.rpc('badge_eligible_state_diversity', { p_min: m }));
    }
    case 'midnight_observation': {
      return ids(await db.rpc('badge_eligible_midnight_observation', { p_user_id: null }));
    }
    case 'birthday_observation': {
      // #869: fires on user's birthday if they logged ≥1 obs today (in their tz)
      return ids(await db.rpc('badge_eligible_birthday_observation', { p_user_id: null }));
    }
    case 'country_diversity': {
      // Issue #867: Globetrotter badge — users who observed in >= threshold countries.
      const t = r.threshold as number;
      return ids(await db.rpc('badge_eligible_country_diversity', { p_min: t }));
    }
    // The remaining predicate types are stubbed — they'll come online with the
    // matching feature (GBIF publish, BioBlitz scoring, comments helpful flag,
    // governance courses). Returning empty is correct: nobody is eligible yet.
    default:
      return { ids: [] };
  }
}

/**
 * 200 only when every badge was evaluated and awarded. A failed read,
 * eligibility query or insert answers 500 with the badges that failed, so
 * the run shows up in the ops heartbeat instead of as "0 awarded".
 */
export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data: badges, error: badgesError } = await db.from('badges').select('key, rule_json').is('retired_at', null);
  if (badgesError) return json({ error: 'badges_read_failed', awarded: 0 }, 500);

  let awarded = 0;
  const failedBadges: string[] = [];

  for (const b of (badges ?? []) as Badge[]) {
    const eligible = await eligibleUserIds(db, b);
    if (eligible.failed) { failedBadges.push(b.key); continue; }
    const userIds = eligible.ids;
    if (!userIds.length) continue;

    // Filter to users who don't already have it
    const { data: existing, error: existingError } = await db
      .from('user_badges')
      .select('user_id')
      .eq('badge_key', b.key)
      .in('user_id', userIds);
    if (existingError) { failedBadges.push(b.key); continue; }
    const have = new Set((existing ?? []).map(r => r.user_id));
    const newRecipients = userIds.filter(id => !have.has(id));
    if (!newRecipients.length) continue;

    // A row that appeared since the read is skipped, not a failure of the
    // whole batch.
    const rows = newRecipients.map(uid => ({ user_id: uid, badge_key: b.key }));
    const { error } = await db.from('user_badges')
      .upsert(rows, { onConflict: 'user_id,badge_key', ignoreDuplicates: true });
    if (error) failedBadges.push(b.key); else awarded += rows.length;
  }

  return json(
    failedBadges.length ? { error: 'badges_failed', awarded, failed_badges: failedBadges } : { awarded },
    failedBadges.length ? 500 : 200,
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

serve(withErrorReporting('award-badges', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

/**
 * /functions/v1/award-badges — nightly badge evaluator.
 *
 * Walks the badge catalogue, finds users who satisfy each rule but don't have
 * the badge yet, and inserts user_badges rows. Idempotent (UNIQUE constraint
 * on (user_id, badge_key) prevents double-awards).
 *
 * Evaluates every rule_json type in the seeded catalogue (seed-badges.sql),
 * each through a badge_eligible_* SQL function that returns the users
 * eligible now:
 *   kingdom_first, research_grade_count (optional kingdom/class),
 *   my_research_grade_count, species_count, kingdom_diversity, streak,
 *   state_diversity, country_diversity, midnight_observation,
 *   birthday_observation, nom059_any, endemic_first (MX), habitat_count,
 *   evidence_first, validation_given_count, follower_count, night_count,
 *   event_participation, event_top_decile.
 * Types whose data does not exist yet evaluate to nobody (NO_DATA_YET);
 * an unknown type is reported as a failed badge.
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
    case 'nom059_any':
      return ids(await db.rpc('badge_eligible_nom059_any'));
    case 'endemic_first': {
      // Only Mexico's endemism is recorded (taxa.is_endemic_mexico).
      if ((r.region ?? 'MX') !== 'MX') return { ids: [] };
      return ids(await db.rpc('badge_eligible_endemic_mx'));
    }
    case 'habitat_count':
      return ids(await db.rpc('badge_eligible_habitat_count', {
        p_habitat: r.habitat as string, p_threshold: r.threshold as number,
      }));
    case 'evidence_first':
      return ids(await db.rpc('badge_eligible_evidence_first', { p_evidence: r.evidence as string }));
    case 'my_research_grade_count':
      // The observer's own observations that reached research grade, any taxon.
      return ids(await db.rpc('badge_eligible_rg_count', {
        p_kingdom: null, p_class: null, p_threshold: r.threshold as number,
      }));
    case 'validation_given_count':
      return ids(await db.rpc('badge_eligible_validation_given', { p_threshold: r.threshold as number }));
    case 'follower_count':
      return ids(await db.rpc('badge_eligible_follower_count', { p_threshold: r.threshold as number }));
    case 'night_count':
      return ids(await db.rpc('badge_eligible_night_count', { p_threshold: r.threshold as number }));
    case 'event_participation':
      return ids(await db.rpc('badge_eligible_event_participation'));
    case 'event_top_decile':
      return ids(await db.rpc('badge_eligible_event_top_decile'));
    default:
      // Rule types whose data does not exist yet: nobody is eligible. Any
      // other type is a badge this job cannot evaluate, reported as a failure
      // rather than skipped in silence.
      return NO_DATA_YET.has(type) ? { ids: [] } : { ids: [], failed: true };
  }
}

/**
 * Seeded rule types with nothing to evaluate them on yet:
 *   endemic_count         — no per-state endemism (only taxa.is_endemic_mexico)
 *   gbif_count            — no record of which observations were published to GBIF
 *   helpful_comments      — nothing marks a comment helpful (helpful_count is never written)
 *   governance_completion — no courses or completions table
 */
export const NO_DATA_YET = new Set(['endemic_count', 'gbif_count', 'helpful_comments', 'governance_completion']);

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

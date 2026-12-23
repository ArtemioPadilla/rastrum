/**
 * generate-wrapped — Fogg Principle of Self-Monitoring (ch. 3, p. 44).
 *
 * Generates annual stats for a user and caches them in wrapped_cache.
 * Returns: total obs, total species, top species, habitats, streak record,
 * top photo, impact (DwC exports, threatened species).
 *
 * Called from /profile/wrapped/[year] page.
 *
 * Issue #725.
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import {
  aggregateWrapped, isWrappedCacheFresh, WRAPPED_PAYLOAD_VERSION, wrappedTimeZone, wrappedYearBounds, type WrappedObservation,
} from './stats.ts';

interface WrappedPayload {
  version: number;
  year: number;
  total_observations: number;
  total_species: number;
  top_species: Array<{ scientific_name: string; common_name_es: string | null; common_name_en: string | null; count: number; thumbnail_url: string | null }>;
  habitats: Array<{ habitat: string; count: number }>;
  longest_streak_days: number;
  first_obs_date: string | null;
  last_obs_date: string | null;
  top_photo_url: string | null;
  top_photo_obs_id: string | null;
  dwc_export_count: number;
  threatened_species_count: number;
  peak_hour: number | null;
  generated_at: string;
}

const failed = () => new Response('Could not build Wrapped', { status: 500 });

/**
 * Wrapped is always the signed-in person's own: the person comes from the
 * request's token, and the cache is keyed by that person. A `user_id` in the
 * query is ignored (older pages still send one).
 */
export async function handler(req: Request): Promise<Response> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return new Response('Unauthorized', { status: 401 });
  }

  const url_env  = Deno.env.get('SUPABASE_URL');
  const role_env = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url_env || !role_env) return new Response('Function not configured', { status: 500 });

  const yearStr = new URL(req.url).searchParams.get('year');
  if (!yearStr) return new Response('Missing year', { status: 400 });
  const year = parseInt(yearStr, 10);
  if (isNaN(year) || year < 2020 || year > new Date().getUTCFullYear()) {
    return new Response('Invalid year', { status: 400 });
  }

  const db = createClient(url_env, role_env);
  const { data: authData, error: authError } = await db.auth.getUser(authHeader.slice('Bearer '.length).trim());
  const userId = authData?.user?.id;
  if (authError || !userId) return new Response('Unauthorized', { status: 401 });

  const { data: cached, error: cacheError } = await db
    .from('wrapped_cache')
    .select('payload, generated_at')
    .eq('user_id', userId)
    .eq('year', year)
    .maybeSingle<{ payload: WrappedPayload; generated_at: string }>();
  if (cacheError) return failed();

  if (cached && isWrappedCacheFresh(cached)) {
    return new Response(JSON.stringify(cached.payload), {
      headers: { 'content-type': 'application/json', 'x-cache': 'HIT' },
    });
  }

  // -------------------------------------------------------------------------
  // Generate fresh stats
  // -------------------------------------------------------------------------
  // The person's year and hours are in their own timezone.
  const { data: profile, error: profileError } = await db
    .from('users')
    .select('timezone')
    .eq('id', userId)
    .maybeSingle<{ timezone: string | null }>();
  if (profileError) return failed();
  const tz = wrappedTimeZone(profile?.timezone);
  const { start: yearStart, end: yearEnd } = wrappedYearBounds(year, tz);

  // Total observations
  const { count: totalObs, error: countError } = await db
    .from('observations')
    .select('id', { count: 'exact', head: true })
    .eq('observer_id', userId)
    .eq('sync_status', 'synced')
    .gte('observed_at', yearStart)
    .lt('observed_at', yearEnd);

  // Observations with identifications for species/habitat/photo data
  const { data: obsData, error: obsError } = await db
    .from('observations')
    .select(`
      id, observed_at, habitat,
      media:media_files(url, thumbnail_url, is_primary, media_type, deleted_at),
      identifications(
        scientific_name, is_primary,
        taxa(common_name_es, common_name_en, nom059_status)
      ),
      reactions:observation_reactions(count)
    `)
    .eq('observer_id', userId)
    .eq('sync_status', 'synced')
    .gte('observed_at', yearStart)
    .lt('observed_at', yearEnd)
    .order('observed_at', { ascending: true })
    .limit(5000);  // Cap for performance

  const stats = aggregateWrapped((obsData ?? []) as unknown as WrappedObservation[], tz);

  // Streak (from user_streaks)
  const { data: streakData, error: streakError } = await db
    .from('user_streaks')
    .select('longest_days')
    .eq('user_id', userId)
    .maybeSingle<{ longest_days: number }>();
  const longestStreak = streakData?.longest_days ?? 0;

  // Darwin Core exports that included this person's observations this year.
  const { count: dwcCount, error: dwcError } = await db
    .from('dwc_export_log')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('exported_at', yearStart)
    .lt('exported_at', yearEnd);

  // A failed read must not become an empty Wrapped, cached for a day.
  if (countError || obsError || streakError || dwcError) return failed();

  const payload: WrappedPayload = {
    version: WRAPPED_PAYLOAD_VERSION,
    year,
    total_observations: totalObs ?? 0,
    ...stats,
    longest_streak_days: longestStreak,
    dwc_export_count: dwcCount ?? 0,
    generated_at: new Date().toISOString(),
  };

  // -------------------------------------------------------------------------
  // Upsert cache
  // -------------------------------------------------------------------------
  // The figures are still returned when the cache write fails; the next
  // visit builds them again.
  const { error: cacheWriteError } = await db
    .from('wrapped_cache')
    .upsert(
      { user_id: userId, year, payload, generated_at: payload.generated_at },
      { onConflict: 'user_id,year' },
    );
  if (cacheWriteError) console.warn('[generate-wrapped] cache write failed');

  return new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json', 'x-cache': 'MISS' },
  });
}

serve(withErrorReporting('generate-wrapped', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";

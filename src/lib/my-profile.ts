/**
 * The signed-in user's own profile row, public and private columns together.
 *
 * public.users is readable column by column: the public columns through the
 * table (the same list anon gets), the owner's non-public ones (timezone,
 * birthday, notification_prefs, last_observation_defaults, …) only through
 * the SECURITY DEFINER RPC get_my_profile(), which returns the caller's row
 * and nothing else. Every own-row read of a non-public column goes through
 * getMyProfile(); tests/unit/users-private-reads.test.ts fails on a direct
 * table read of one anywhere else in src.
 *
 * Cached per signed-in user for the page's lifetime. Call
 * invalidateMyProfile() after writing to the user's row, or pass
 * { fresh: true } where a value must be current (counters, gates).
 */
import { getCachedUser, getSupabase } from './supabase';

/** Columns of one's own row read from the table: the public ones. */
export const MY_PUBLIC_COLUMNS = [
  'id', 'username', 'display_name', 'bio', 'avatar_url', 'region_primary',
  'country_code', 'joined_at', 'is_expert', 'expert_taxa', 'credentialed_researcher',
  'karma_total', 'karma_updated_at', 'observation_count', 'species_count',
  'obs_count_7d', 'obs_count_30d', 'last_observation_at', 'follower_count',
  'following_count', 'profile_public', 'profile_privacy', 'gamification_opt_in',
  'hide_from_leaderboards',
].join(', ');

/** Columns get_my_profile() returns (besides id). */
export const MY_PRIVATE_COLUMNS = [
  'created_at', 'updated_at', 'preferred_lang', 'observer_license',
  'streak_digest_opt_in', 'stats_cached_at', 'stats_json', 'credentialed_at',
  'credentialed_by', 'notification_prefs', 'grace_until', 'vote_count',
  'dismissed_privacy_intro_at', 'onboarding_completed_at', 'centroid_geog',
  'country_code_source', 'timezone', 'last_active_at', 'surprises_opt_in',
  'last_observation_defaults', 'email_notifications_enabled',
  'last_digest_sent_at', 'birthday',
].join(', ');

export interface MyProfile {
  id: string;
  username: string | null;
  display_name: string | null;
  bio: string | null;
  avatar_url: string | null;
  region_primary: string | null;
  country_code: string | null;
  joined_at: string | null;
  is_expert: boolean | null;
  expert_taxa: string[] | null;
  credentialed_researcher: boolean | null;
  karma_total: number | null;
  karma_updated_at: string | null;
  observation_count: number | null;
  species_count: number | null;
  obs_count_7d: number | null;
  obs_count_30d: number | null;
  last_observation_at: string | null;
  follower_count: number | null;
  following_count: number | null;
  profile_public: boolean | null;
  profile_privacy: Record<string, string> | null;
  gamification_opt_in: boolean | null;
  hide_from_leaderboards: boolean | null;
  created_at: string | null;
  updated_at: string | null;
  preferred_lang: string | null;
  observer_license: string | null;
  streak_digest_opt_in: boolean | null;
  stats_cached_at: string | null;
  stats_json: Record<string, unknown> | null;
  credentialed_at: string | null;
  credentialed_by: string | null;
  notification_prefs: Record<string, unknown> | null;
  grace_until: string | null;
  vote_count: number | null;
  dismissed_privacy_intro_at: string | null;
  onboarding_completed_at: string | null;
  centroid_geog: unknown;
  country_code_source: string | null;
  timezone: string | null;
  last_active_at: string | null;
  surprises_opt_in: boolean | null;
  last_observation_defaults: Record<string, unknown> | null;
  email_notifications_enabled: boolean | null;
  last_digest_sent_at: string | null;
  birthday: string | null;
}

let cache: { uid: string; promise: Promise<MyProfile | null> } | null = null;

async function load(uid: string): Promise<MyProfile | null> {
  const sb = getSupabase();
  const [pub, priv] = await Promise.all([
    sb.from('users').select(MY_PUBLIC_COLUMNS).eq('id', uid).maybeSingle(),
    sb.rpc('get_my_profile').maybeSingle(),
  ]);
  if (pub.error || !pub.data) return null;
  let privRow = priv.data as Record<string, unknown> | null;
  if (priv.error) {
    // TRANSITIONAL: until get_my_profile() is applied in this environment
    // (the site can deploy before the schema), read the same columns from
    // the table, which authenticated can still do. Removed together with
    // authenticated's table-level SELECT on users.
    const fb = await sb.from('users').select(MY_PRIVATE_COLUMNS).eq('id', uid).maybeSingle();
    if (fb.error) return null;
    privRow = fb.data as unknown as Record<string, unknown> | null;
  }
  if (!privRow) return null;
  return { ...(pub.data as unknown as Record<string, unknown>), ...privRow, id: uid } as unknown as MyProfile;
}

/** The signed-in user's whole row, or null signed out / on error. */
export async function getMyProfile(opts: { fresh?: boolean } = {}): Promise<MyProfile | null> {
  const user = await getCachedUser();
  if (!user) { cache = null; return null; }
  if (!opts.fresh && cache && cache.uid === user.id) return cache.promise;
  const promise = load(user.id).catch(() => null);
  cache = { uid: user.id, promise };
  // A failed read is not cached: the next caller tries again.
  void promise.then((r) => { if (r === null && cache?.promise === promise) cache = null; });
  return promise;
}

/** Drop the cached row; call after any write to the user's own row. */
export function invalidateMyProfile(): void {
  cache = null;
}

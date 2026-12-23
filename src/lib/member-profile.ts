// Members' profile fields (bio, region, counts, karma, expertise) come from
// member_profiles(), not from users columns: for a private profile the
// reader does not follow, the database blanks them (id, username and avatar
// stay). Own row included. Pages still apply each field's facet.
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from './supabase';

const BATCH = 200; // member_profiles() answers at most 200 ids per call

export interface MemberProfile {
  id: string;
  username: string | null;
  avatar_url: string | null;
  display_name: string | null;
  bio: string | null;
  region_primary: string | null;
  country_code: string | null;
  joined_at: string | null;
  is_expert: boolean | null;
  expert_taxa: string[] | null;
  karma_total: number | null;
  observation_count: number | null;
  species_count: number | null;
  obs_count_7d: number | null;
  obs_count_30d: number | null;
  last_observation_at: string | null;
  follower_count: number | null;
  following_count: number | null;
}

/** id → profile for the members asked about. A failed read throws: an
 *  unknown count is not 0. */
export async function memberProfiles(
  ids: Iterable<string | null | undefined>,
  client?: SupabaseClient,
): Promise<Map<string, MemberProfile>> {
  const out = new Map<string, MemberProfile>();
  const list = [...new Set([...ids].filter((id): id is string => !!id))];
  const supabase = client ?? getSupabase();
  for (let i = 0; i < list.length; i += BATCH) {
    const { data, error } = await supabase.rpc('member_profiles', { p_ids: list.slice(i, i + BATCH) });
    if (error) throw error;
    for (const row of (data ?? []) as MemberProfile[]) out.set(row.id, row);
  }
  return out;
}

/** One member's profile, or null when there is no such member. */
export async function memberProfile(id: string, client?: SupabaseClient): Promise<MemberProfile | null> {
  return (await memberProfiles([id], client)).get(id) ?? null;
}

/** memberProfile() in a query's shape, for code written around one: the
 *  error is returned, not thrown. */
export async function memberProfileResult(
  id: string,
  client?: SupabaseClient,
): Promise<{ data: MemberProfile | null; error: unknown }> {
  try {
    return { data: await memberProfile(id, client), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

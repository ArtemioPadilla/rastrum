// Names follow each member's real_name setting. Pages ask users (and the
// leaderboard view) for usernames, then ask member_names() for the names this
// reader may see; the database applies the setting. A visitor sees usernames
// only, and their requests must not ask for users.display_name at all.
import { getCachedUser, getSupabase } from './supabase';
import { logLoadFailure } from './load-error';

const BATCH = 500;

/** Console searches need this many characters (find_members() agrees). */
export const MIN_SEARCH = 3;

/** id → name for the members whose name this reader may see (their own,
 *  the ones their owners' setting allows, all of them for console staff).
 *  Absent ids: show the username. Empty for a visitor. */
export async function memberNames(ids: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const list = [...new Set([...ids].filter((id): id is string => !!id))];
  if (!list.length) return names;
  const user = await getCachedUser().catch(() => null);
  if (!user) return names;
  const supabase = getSupabase();
  for (let i = 0; i < list.length; i += BATCH) {
    const { data, error } = await supabase.rpc('member_names', { p_ids: list.slice(i, i + BATCH) });
    // Without them the usernames stand alone.
    if (error) {
      logLoadFailure('member names', error);
      continue;
    }
    for (const row of (data ?? []) as Array<{ id: string; display_name: string | null }>) {
      if (row.display_name) names.set(row.id, row.display_name);
    }
  }
  return names;
}

/** Sets each row's display_name from memberNames(); null where it is hidden. */
export async function withMemberNames<T>(
  rows: T[],
  idOf: (row: T) => string | null | undefined,
  set: (row: T, name: string | null) => void,
): Promise<T[]> {
  const names = await memberNames(rows.map(idOf));
  for (const row of rows) {
    const id = idOf(row);
    set(row, id ? names.get(id) ?? null : null);
  }
  return rows;
}

/** Console search by username or name (find_members(), staff only): the ids
 *  of up to `limit` (at most 25) members, for a `.in('id', …)` filter.
 *  Shorter than MIN_SEARCH characters (after trimming), the answer is empty. */
export async function findMemberIds(query: string, limit = 25): Promise<string[]> {
  const { data, error } = await getSupabase().rpc('find_members', { p_query: query, p_limit: limit });
  if (error) throw error;
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
}

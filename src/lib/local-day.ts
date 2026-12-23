/**
 * "Today" as a member's streak counts it. The server decides (member_day()
 * in supabase-schema.sql: their zone, else solar time where they last
 * observed), so the page and the streak never disagree; this only asks.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The signed-in member's day (YYYY-MM-DD), or null when it cannot be read. */
export async function loadMyLocalDay(c: SupabaseClient): Promise<string | null> {
  try {
    const { data, error } = await c.rpc('my_local_day');
    if (error || typeof data !== 'string' || !ISO_DAY.test(data)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Whole days from `from` to `to`, both YYYY-MM-DD calendar days. */
export function daysBetween(from: string, to: string): number | null {
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to)) return null;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The device's own zone, for the hour of day when no zone is saved. */
export function deviceTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

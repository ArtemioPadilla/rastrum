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

export interface DayCount { bucket_date: string; daily_count: number }

/** The signed-in member's observations per day of their own, the last `days` days (my_calendar_buckets). */
export async function loadMyDayCounts(c: SupabaseClient, days: number): Promise<DayCount[] | null> {
  try {
    const { data, error } = await c.rpc('my_calendar_buckets', { p_days: days });
    if (error || !Array.isArray(data)) return null;
    return (data as DayCount[]).filter((r) => ISO_DAY.test(r.bucket_date) && Number.isFinite(r.daily_count));
  } catch {
    return null;
  }
}

/** Whether the member observed on `day`; null when either was unknown. */
export function observedOn(counts: DayCount[] | null, day: string | null): boolean | null {
  if (!counts || !day) return null;
  return counts.some((r) => r.bucket_date === day && r.daily_count > 0);
}

/** Whether the member has observed today, their own day; null when unknown. */
export async function observedOnMyDay(c: SupabaseClient): Promise<boolean | null> {
  const [day, counts] = await Promise.all([loadMyLocalDay(c), loadMyDayCounts(c, 2)]);
  return observedOn(counts, day);
}

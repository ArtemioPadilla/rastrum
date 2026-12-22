/**
 * When a user's weekly digest is due. The cron runs hourly; a user gets the
 * digest once a week, from Monday 14:00 in their own time zone (UTC when
 * unknown or invalid) until that Monday ends, so a failed or missed hour is
 * retried at the next one; and never twice within six days, so a repeated
 * hour cannot double-send. Pure (Intl only), so vitest can import it.
 */

/** 0 = Sunday … 6 = Saturday, in the user's local time. */
export const DIGEST_WEEKDAY = 1;
export const DIGEST_LOCAL_HOUR = 14;
export const MIN_DAYS_BETWEEN_DIGESTS = 6;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Weekday and hour at `now` in `timeZone` (UTC if it is missing or invalid). */
export function localWeekdayHour(now: Date, timeZone: string | null): { weekday: number; hour: number } {
  const fmt = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(now);
  let parts: Intl.DateTimeFormatPart[];
  try { parts = fmt(timeZone || 'UTC'); } catch { parts = fmt('UTC'); }
  const weekday = WEEKDAYS.indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN) % 24;
  return { weekday, hour };
}

export function isDigestDue(now: Date, timeZone: string | null, lastSentAt: string | null): boolean {
  const { weekday, hour } = localWeekdayHour(now, timeZone);
  if (weekday !== DIGEST_WEEKDAY || hour < DIGEST_LOCAL_HOUR) return false;
  if (!lastSentAt) return true;
  const last = Date.parse(lastSentAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= MIN_DAYS_BETWEEN_DIGESTS * 24 * 60 * 60 * 1000;
}

/** The public page of an observation (locale-neutral, see CLAUDE.md). */
export function observationShareUrl(observationId: string): string {
  return `https://rastrum.org/share/obs/?id=${encodeURIComponent(observationId)}`;
}

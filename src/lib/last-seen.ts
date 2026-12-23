/**
 * "Last seen …" on a community card, from users.last_observation_at (the
 * last day a visitor can see the member observed, or null). Null when there
 * is no usable date: the card then leaves the line out rather than saying
 * "—" or an invalid date.
 */
export interface LastSeenStrings {
  lastSeenTpl: string;
  today: string;
  yesterday: string;
  daysAgoTpl: string;
  monthsAgoTpl: string;
  yearsAgoTpl: string;
}

export function lastSeenLabel(iso: string | null | undefined, s: LastSeenStrings, now: number = Date.now()): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const days = Math.floor((now - at) / 86_400_000);
  const when = days <= 0 ? s.today
    : days === 1 ? s.yesterday
    : days < 30 ? s.daysAgoTpl.replace('{n}', String(days))
    : days < 365 ? s.monthsAgoTpl.replace('{n}', String(Math.floor(days / 30)))
    : s.yearsAgoTpl.replace('{n}', String(Math.floor(days / 365)));
  return s.lastSeenTpl.replace('{when}', when);
}

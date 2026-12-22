/**
 * Guest identifications per IP per hour. Schools, workshops and mobile
 * carriers put many people behind one IP, so a group would run out of a
 * smaller budget within minutes.
 */
export const GUEST_LIMIT_PER_HOUR = 30;
export const GUEST_LIMIT_WINDOW_SEC = 60 * 60;

/**
 * Who gets identify's per-IP guest limit: every caller that is neither the
 * service caller (api, mcp, retry-unidentified) nor a verified user. A bearer
 * that does not resolve to a user (the anon key supabase-js sends for
 * guests, an expired or made-up token) counts as a guest. Pure.
 */
export function needsAnonRateLimit(caller: { isServiceCaller: boolean; userId: string | null }): boolean {
  return !caller.isServiceCaller && !caller.userId;
}

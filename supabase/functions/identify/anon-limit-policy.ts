/**
 * Who gets identify's per-IP guest limit: every caller that is neither the
 * service caller (api, mcp, retry-unidentified) nor a verified user. A bearer
 * that does not resolve to a user (the anon key supabase-js sends for
 * guests, an expired or made-up token) counts as a guest. Pure.
 */
export function needsAnonRateLimit(caller: { isServiceCaller: boolean; userId: string | null }): boolean {
  return !caller.isServiceCaller && !caller.userId;
}

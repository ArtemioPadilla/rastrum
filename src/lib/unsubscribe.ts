/**
 * The unsubscribe page's query string (?uid=&token=), checked before the
 * POST so a mangled link shows "invalid" without a round trip. The server
 * verifies the token itself (supabase/functions/_shared/unsubscribe-token.ts).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{64}$/i;

export function parseUnsubscribeParams(search: string): { uid: string; token: string } | null {
  const q = new URLSearchParams(search);
  const uid = q.get('uid') ?? '';
  const token = q.get('token') ?? '';
  return UUID_RE.test(uid) && TOKEN_RE.test(token) ? { uid, token } : null;
}

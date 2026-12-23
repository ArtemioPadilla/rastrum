/**
 * Why creating an API token failed, in the kinds a person acts on
 * differently: sign in again, pick the scopes again, the admin scope is for
 * admins only, check the connection, or try again.
 */
export type TokenCreateFailure = 'sign_in' | 'scopes' | 'admin_only' | 'offline' | 'other';

export class TokenCreateError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

export function tokenCreateFailure(err: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): TokenCreateFailure {
  if (err instanceof TokenCreateError) {
    if (err.status === 401) return 'sign_in';
    if (err.status === 400) return 'scopes';
    if (err.status === 403) return 'admin_only';
    return 'other';
  }
  if (!online) return 'offline';
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message)) return 'offline';
  return 'other';
}

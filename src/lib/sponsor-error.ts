/**
 * The sponsorships client throws errors whose message carries the server's
 * code (`createCredential: label_already_in_use | …`). This picks out the
 * kinds a person acts on differently, so the page can say what to do next
 * without showing the message itself.
 */
export type SponsorErrorKind =
  | 'sign_in'
  | 'label_taken'
  | 'subscription_token'
  | 'key_refused'
  | 'bad_endpoint'
  | 'bad_model'
  | 'no_such_member'
  | 'self'
  | 'already_exists'
  | 'limits'
  | 'cap_below_used'
  | 'key_revoked'
  | 'three_strike'
  | 'not_allowed'
  | 'offline'
  | 'other';

const CODE_KIND: Record<string, SponsorErrorKind> = {
  not_authenticated: 'sign_in',
  session_token_corrupted_please_sign_in_again: 'sign_in',
  no_auth: 'sign_in',
  // The function's answer when the person's session token is not valid.
  invalid_token: 'sign_in',
  label_already_in_use: 'label_taken',
  subscription_token_not_accepted: 'subscription_token',
  unrecognized_secret_prefix: 'key_refused',
  validation_failed: 'key_refused',
  provider_mismatch: 'key_refused',
  invalid_endpoint: 'bad_endpoint',
  invalid_model: 'bad_model',
  model_length_1_64: 'bad_model',
  beneficiary_not_found: 'no_such_member',
  sponsor_not_found: 'no_such_member',
  cannot_request_self: 'self',
  sponsorship_exists: 'already_exists',
  request_exists: 'already_exists',
  cap_out_of_range: 'limits',
  daily_cap_out_of_range: 'limits',
  cap_below_used: 'cap_below_used',
  credential_revoked: 'key_revoked',
  three_strike: 'three_strike',
  forbidden: 'not_allowed',
  sponsor_only: 'not_allowed',
  requester_only: 'not_allowed',
};

export interface SponsorError {
  kind: SponsorErrorKind;
  /** The server code found, for a log line; never shown. */
  code: string;
  /** For cap_below_used: how many calls the pool has already used. */
  used?: string;
}

export function sponsorError(err: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): SponsorError {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  for (const token of msg.match(/[a-z][a-z0-9_]+/g) ?? []) {
    const kind = CODE_KIND[token];
    if (!kind) continue;
    const used = kind === 'cap_below_used' ? /already used (\d+)/.exec(msg)?.[1] : undefined;
    return { kind, code: token, ...(used ? { used } : {}) };
  }
  if (/already used (\d+)/.test(msg)) return { kind: 'cap_below_used', code: 'cap_below_used', used: /already used (\d+)/.exec(msg)![1] };
  if (!online || (err instanceof TypeError && /fetch|network|load failed/i.test(msg))) return { kind: 'offline', code: 'offline' };
  return { kind: 'other', code: /\b(\d{3})\b/.exec(msg)?.[1] ?? 'unknown' };
}

/** The sentence for an error, from `text` (one per kind; `other` is the fallback). */
export function sponsorErrorText(err: unknown, text: Partial<Record<SponsorErrorKind, string>>, what = 'sponsoring action'): string {
  const e = sponsorError(err);
  console.warn(`[rastrum] ${what} failed (${e.code})`);
  const s = text[e.kind] ?? text.other ?? '';
  return e.used ? s.replace('{0}', e.used) : s;
}

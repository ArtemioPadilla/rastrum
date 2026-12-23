/**
 * What went wrong when signing in, in the few kinds a person acts on
 * differently: wait (too many attempts), ask for a new code (wrong or
 * expired), check the connection, fix the address, use email instead of a
 * passkey, or try again. The page shows a sentence for the kind; the
 * error's own text never reaches it.
 */
export type SignInFailure =
  | 'rate_limited'
  | 'bad_code'
  | 'offline'
  | 'bad_email'
  | 'no_passkey'
  | 'cancelled'
  | 'other';

const RATE_CODES = new Set(['over_email_send_rate_limit', 'over_request_rate_limit', 'over_sms_send_rate_limit']);
const CODE_CODES = new Set(['otp_expired']);
const EMAIL_CODES = new Set(['email_address_invalid', 'email_address_not_authorized']);

export function signInFailure(err: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): SignInFailure {
  const o = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const code = typeof o.code === 'string' ? o.code : '';
  const msg = typeof o.message === 'string' ? o.message : typeof err === 'string' ? err : '';
  // auth-js also uses AuthRetryableFetchError for a 5xx; only status 0 is "no connection".
  const unreachable = o.name === 'AuthRetryableFetchError' && (o.status === 0 || o.status === undefined);
  if (!online || unreachable || /failed to fetch|networkerror|load failed/i.test(msg)) return 'offline';
  if (o.status === 429 || RATE_CODES.has(code) || /rate limit|too many/i.test(msg)) return 'rate_limited';
  if (CODE_CODES.has(code) || /token has expired|otp.*(expired|invalid)|invalid.*(token|otp)/i.test(msg)) return 'bad_code';
  if (EMAIL_CODES.has(code) || /invalid.*email|email.*invalid/i.test(msg)) return 'bad_email';
  if (/no passkey registered/i.test(msg)) return 'no_passkey';
  if (o.name === 'NotAllowedError' || o.name === 'AbortError' || /cancel+ed/i.test(msg)) return 'cancelled';
  return 'other';
}

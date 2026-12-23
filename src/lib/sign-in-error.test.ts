import { describe, it, expect } from 'vitest';
import { signInFailure } from './sign-in-error';

const api = (status: number, code: string, message = 'x') => ({ name: 'AuthApiError', status, code, message });

describe('signInFailure', () => {
  it.each([
    ['email send limit', api(429, 'over_email_send_rate_limit', 'email rate limit exceeded'), 'rate_limited'],
    ['request limit', api(429, 'over_request_rate_limit'), 'rate_limited'],
    ['a bare 429', { status: 429 }, 'rate_limited'],
    ['an expired code', api(403, 'otp_expired', 'Token has expired or is invalid'), 'bad_code'],
    ['an expired code known only by its code', api(403, 'otp_expired', 'x'), 'bad_code'],
    ['a wrong code without a code field', { status: 403, message: 'Token has expired or is invalid' }, 'bad_code'],
    ['no network', { name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' }, 'offline'],
    ['a server error auth-js marks retryable', { name: 'AuthRetryableFetchError', status: 500, message: 'x' }, 'other'],
    ['a fetch TypeError', new TypeError('Failed to fetch'), 'offline'],
    ['a bad address', api(400, 'email_address_invalid', 'Email address "x" is invalid'), 'bad_email'],
    ['no passkey', new Error('No passkey registered on this account.'), 'no_passkey'],
    ['a passkey prompt closed', new Error('Passkey verification cancelled'), 'cancelled'],
    ['WebAuthn NotAllowedError', Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' }), 'cancelled'],
    ['email codes turned off (no code was sent)', api(422, 'otp_disabled', 'Signups not allowed for otp'), 'other'],
    ['a server error', api(500, 'unexpected_failure', 'Database error saving new user'), 'other'],
    ['nothing useful', null, 'other'],
  ])('%s', (_n, err, kind) => {
    expect(signInFailure(err, true)).toBe(kind);
  });

  it('is "offline" whatever the error when the browser is offline', () => {
    expect(signInFailure(api(429, 'over_request_rate_limit'), false)).toBe('offline');
  });

  it('never returns the error text', () => {
    const kinds = ['rate_limited', 'bad_code', 'offline', 'bad_email', 'no_passkey', 'cancelled', 'other'];
    expect(kinds).toContain(signInFailure({ message: 'secret detail 1234' }, true));
  });
});

import { describe, it, expect, vi } from 'vitest';
import { sponsorError, sponsorErrorText } from './sponsor-error';

describe('sponsorError', () => {
  it.each([
    ['createCredential: label_already_in_use | A credential with the label "x" exists', 'label_taken'],
    ['createCredential: subscription_token_not_accepted', 'subscription_token'],
    ['createCredential: validation_failed | 401 from provider', 'key_refused'],
    ['createCredential: unrecognized_secret_prefix', 'key_refused'],
    ['createCredential: invalid_endpoint', 'bad_endpoint'],
    ['updatePool: invalid_model', 'bad_model'],
    ['createSponsorship: beneficiary_not_found', 'no_such_member'],
    ['createRequest: cannot_request_self', 'self'],
    ['createSponsorship: sponsorship_exists', 'already_exists'],
    ['updatePool: daily_cap_out_of_range', 'limits'],
    ['approveRequest: credential_revoked', 'key_revoked'],
    ['patchSponsorship: three_strike', 'three_strike'],
    ['approveRequest: sponsor_only', 'not_allowed'],
    ['not_authenticated', 'sign_in'],
    ['rotateCredential: invalid_token', 'sign_in'],
    ['rejectRequest: 500', 'other'],
    ['duplicate key value violates unique constraint', 'other'],
  ])('%s', (msg, kind) => {
    expect(sponsorError(new Error(msg), true).kind).toBe(kind);
  });

  it('keeps the number for a cap below what was used', () => {
    expect(sponsorError(new Error('updatePool: cap_below_used | already used 42'), true)).toMatchObject({ kind: 'cap_below_used', used: '42' });
  });

  it('is offline when the browser is or fetch failed', () => {
    expect(sponsorError(new Error('rejectRequest: 500'), false).kind).toBe('offline');
    expect(sponsorError(new TypeError('Failed to fetch'), true).kind).toBe('offline');
  });

  it('shows the sentence, fills the number and logs only the code', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const text = { cap_below_used: 'At least {0}.', other: 'Try again.' };
    expect(sponsorErrorText(new Error('updatePool: cap_below_used | already used 7 secret'), text)).toBe('At least 7.');
    expect(sponsorErrorText(new Error('some secret detail'), text)).toBe('Try again.');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret');
    warn.mockRestore();
  });
});

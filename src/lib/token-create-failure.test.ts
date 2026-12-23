import { describe, it, expect } from 'vitest';
import { TokenCreateError, tokenCreateFailure } from './token-create-failure';

describe('tokenCreateFailure', () => {
  it.each([
    [new TokenCreateError(401), 'sign_in'],
    [new TokenCreateError(400), 'scopes'],
    [new TokenCreateError(403), 'admin_only'],
    [new TokenCreateError(500), 'other'],
    [new TypeError('Failed to fetch'), 'offline'],
    [new SyntaxError('Unexpected token < in JSON'), 'other'],
  ])('%s', (err, kind) => {
    expect(tokenCreateFailure(err, true)).toBe(kind);
  });
  it('is offline when the browser is', () => {
    expect(tokenCreateFailure(new TokenCreateError(500), true)).toBe('other');
    expect(tokenCreateFailure(new Error('x'), false)).toBe('offline');
  });
});

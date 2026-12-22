import { describe, expect, it } from 'vitest';
import { isSubscriptionToken } from './subscription-token';

// Fake values built at run time: only the prefix matters.
const fake = (kind: string) => ['sk', 'ant', kind, 'x'].join('-');

describe('isSubscriptionToken', () => {
  it('is a Claude subscription token, whatever its version or leading space', () => {
    expect(isSubscriptionToken(fake('oat01'))).toBe(true);
    expect(isSubscriptionToken(` ${fake('oat02')}`)).toBe(true);
  });
  it('is not an API key or another provider key', () => {
    expect(isSubscriptionToken(fake('api03'))).toBe(false);
    expect(isSubscriptionToken('sk-proj-x')).toBe(false);
    expect(isSubscriptionToken('')).toBe(false);
  });
});

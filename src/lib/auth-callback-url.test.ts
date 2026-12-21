import { describe, it, expect, vi } from 'vitest';

vi.mock('./supabase', () => ({ getSupabase: () => ({}) }));

import { callbackUrl } from './auth';

describe('callbackUrl', () => {
  const base = `${window.location.origin}/auth/callback/`;

  it('is the allow-listed callback with no return path', () => {
    expect(callbackUrl()).toBe(base);
    expect(callbackUrl(null)).toBe(base);
  });

  it('adds a validated, encoded ?next= and never changes the path', () => {
    expect(callbackUrl('/en/chat/?attach=observation:abc'))
      .toBe(`${base}?next=%2Fen%2Fchat%2F%3Fattach%3Dobservation%3Aabc`);
  });

  it('drops an unsafe return path', () => {
    for (const bad of ['//evil.example/en/', '/auth/callback/', 'javascript:alert(1)', '/en/console/']) {
      expect(callbackUrl(bad)).toBe(base);
    }
  });
});

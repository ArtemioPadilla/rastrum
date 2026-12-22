/**
 * "Sign out" ends this device's session; "Sign out everywhere" every
 * session. supabase-js defaults to every session, and its global sign-out
 * leaves the stored session in place when the server call fails (as it
 * does with a corrupted token), so the local scope is also the one that
 * reliably clears this device.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const signOut = vi.fn(async (_opts?: { scope?: string }) => ({ error: null }));
vi.mock('../../src/lib/supabase', () => ({
  getSupabase: () => ({ auth: { signOut } }),
  getCachedSession: async () => ({ access_token: 'tok\u00e9n' }),
}));

beforeEach(() => signOut.mockClear());

describe('sign-out scope', () => {
  it('signOut ends this device only', async () => {
    const { signOut: out } = await import('../../src/lib/auth');
    await out();
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('signOutEverywhere ends every session', async () => {
    const { signOutEverywhere } = await import('../../src/lib/auth');
    await signOutEverywhere();
    expect(signOut).toHaveBeenCalledWith({ scope: 'global' });
  });

  it('a corrupted stored token is cleared from this device', async () => {
    const { listCredentials } = await import('../../src/lib/sponsorships');
    await expect(listCredentials()).rejects.toThrow('session_token_corrupted_please_sign_in_again');
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });
});

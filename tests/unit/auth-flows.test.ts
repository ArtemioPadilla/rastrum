/**
 * Sign-in, session and sign-out (src/lib/auth.ts, src/lib/supabase.ts)
 * through the real supabase-js client against the fake Auth server
 * (tests/unit/_support/fake-backend.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installFakeBackend, FakeBackend, identity, STORAGE_KEY, storedSession, USER_ID } from './_support/fake-backend';

type AuthMod = typeof import('../../src/lib/auth');
type SbMod = typeof import('../../src/lib/supabase');
let be: FakeBackend;
let auth: AuthMod;
let sb: SbMod;

async function load(opts: Parameters<typeof installFakeBackend>[0] = {}) {
  vi.resetModules();
  be = installFakeBackend(opts);
  auth = await import('../../src/lib/auth');
  sb = await import('../../src/lib/supabase');
}

const stored = () => localStorage.getItem(STORAGE_KEY);

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await load({ signedIn: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('email code sign-in', () => {
  it('asks for a code with the callback URL carrying a safe return path', async () => {
    const { error } = await auth.requestEmailOtp('observer@example.test', '/es/observar/?x=1');
    expect(error).toBeNull();
    const [req] = be.calls('POST', '/auth/v1/otp');
    expect(req.body).toMatchObject({ email: 'observer@example.test', create_user: true });
    const redirect = new URL(req.query.get('redirect_to') ?? '');
    expect(redirect.pathname).toBe('/auth/callback/');
    expect(redirect.searchParams.get('next')).toBe('/es/observar/?x=1');
  });

  it('drops a return path that leaves the site', async () => {
    await auth.requestEmailOtp('observer@example.test', '//evil.example/');
    const redirect = new URL(be.calls('POST', '/auth/v1/otp')[0].query.get('redirect_to') ?? '');
    expect(redirect.search).toBe('');
  });

  it('a correct code stores the session, which the app then reads without asking the server', async () => {
    const { data, error } = await auth.verifyEmailOtp('observer@example.test', '123456');
    expect(error).toBeNull();
    expect(data.session?.access_token).toBe('at-otp');
    expect(JSON.parse(stored() ?? '{}').access_token).toBe('at-otp');

    const before = be.requests.length;
    expect((await sb.getCachedSession())?.user.id).toBe(USER_ID);
    expect(be.requests.length).toBe(before);
  });

  it('a wrong code stores nothing', async () => {
    const { data, error } = await auth.verifyEmailOtp('observer@example.test', '000000');
    expect(error).toBeTruthy();
    expect(data.session).toBeNull();
    expect(stored()).toBeNull();
    expect(await sb.getCachedSession()).toBeNull();
  });
});

describe('session', () => {
  it('a stored session past its expiry is refreshed once, even when asked for twice at the same time', async () => {
    await load({ signedIn: false });
    localStorage.setItem(STORAGE_KEY, storedSession({ accessToken: 'at-old', expiresIn: -60 }));
    const [a, b] = await Promise.all([sb.getCachedSession(), sb.getCachedSession()]);
    expect(a?.access_token).toBe('at-2');
    expect(b?.access_token).toBe('at-2');
    expect(be.calls('POST', '/auth/v1/token')).toHaveLength(1);
  });

  it('a refresh token the server no longer accepts leaves no session', async () => {
    await load({ signedIn: false });
    localStorage.setItem(STORAGE_KEY, storedSession({ accessToken: 'at-old', refreshToken: 'rt-revoked', expiresIn: -60 }));
    expect(await sb.getCachedSession()).toBeNull();
  });

  it('offline, an unexpired stored session still opens the app', async () => {
    await load();
    be.online = false;
    expect((await sb.getCachedSession())?.access_token).toBe('at-1');
  });

  it('a revoked access token gives no current user', async () => {
    await load();
    be.validTokens.clear();
    expect(await auth.getCurrentUser()).toBeNull();
  });
});

describe('sign-out', () => {
  it('ends this device\'s session on the server and on this device, not the others', async () => {
    await load();
    expect(await sb.getCachedSession()).not.toBeNull();
    await auth.signOut();

    const [req] = be.calls('POST', '/auth/v1/logout');
    expect(req.query.get('scope')).toBe('local');
    expect(be.validTokens.has('at-1')).toBe(false);
    expect(stored()).toBeNull();
    expect(await sb.getCachedSession()).toBeNull();
  });

  it('sign-out everywhere asks the server to end every session', async () => {
    await load();
    await auth.signOutEverywhere();
    expect(be.calls('POST', '/auth/v1/logout')[0].query.get('scope')).toBe('global');
    expect(stored()).toBeNull();
  });
});

describe('linked identities', () => {
  it('lists each linked provider with its email', async () => {
    await load();
    be.identities = [identity('email'), identity('github')];
    expect((await auth.listMyIdentities()).map((i) => [i.provider, i.email])).toEqual([
      ['email', 'email@example.test'],
      ['github', 'github@example.test'],
    ]);
  });

  it('will not remove the last way to sign in', async () => {
    await load();
    await expect(auth.unlinkIdentity('email')).rejects.toThrow('cannot_remove_last_identity');
    expect(be.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
  });

  it('removes one of two', async () => {
    await load();
    be.identities = [identity('email'), identity('github')];
    await auth.unlinkIdentity('github');
    expect(be.identities.map((i) => i.provider)).toEqual(['email']);
  });

  it('signed out, lists nothing and refuses to unlink', async () => {
    expect(await auth.listMyIdentities()).toEqual([]);
    await expect(auth.unlinkIdentity('github')).rejects.toThrow('not_authenticated');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

// getMyProfile(): public columns from the table (not the name, not the
// profile fields), the profile fields from member_profiles(), private ones
// from get_my_profile(), the name from member_name(). A new account with no
// profile row yet reads as null, and callers fall back to the email.

const getCachedUser = vi.fn();
const calls: string[] = [];
let tableRow: Record<string, unknown> | null = null;
let name: string | null = null;
let nameError: { message: string } | null = null;
let fieldsError: { message: string } | null = null;
let fieldsArgs: unknown = null;
let selected = '';
vi.mock('../../src/lib/supabase', () => ({
  getCachedUser: () => getCachedUser(),
  getSupabase: () => ({
    from: (t: string) => ({
      select: (cols: string) => {
        calls.push(`from:${t}`); selected = cols;
        return { eq: () => ({ maybeSingle: async () => ({ data: tableRow, error: null }) }) };
      },
    }),
    rpc: (fn: string, args?: unknown) => {
      calls.push(`rpc:${fn}`);
      if (fn === 'member_profiles') {
        fieldsArgs = args;
        return Promise.resolve(fieldsError ? { data: null, error: fieldsError }
          : { data: tableRow ? [{ id: 'me', username: 'ana', bio: 'Botánica', karma_total: 42, follower_count: 3 }] : [], error: null });
      }
      if (fn === 'get_my_profile') return { maybeSingle: async () => ({ data: tableRow ? { id: 'me', timezone: 'UTC' } : null, error: null }) };
      return Promise.resolve({ data: nameError ? null : name, error: nameError });
    },
  }),
}));
const { getMyProfile, invalidateMyProfile } = await import('../../src/lib/my-profile');

afterEach(() => { calls.length = 0; nameError = null; fieldsError = null; fieldsArgs = null; getCachedUser.mockReset(); invalidateMyProfile(); });

describe('getMyProfile', () => {
  it('reads the name through member_name(), not from the table', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    name = 'Ana Pérez';
    const p = await getMyProfile();
    expect(selected.split(', ')).not.toContain('display_name');
    expect(calls.sort()).toEqual(['from:users', 'rpc:get_my_profile', 'rpc:member_name', 'rpc:member_profiles']);
    expect(p).toMatchObject({ id: 'me', username: 'ana', display_name: 'Ana Pérez', timezone: 'UTC' });
  });

  it('reads the profile fields through member_profiles(), not from the table', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    name = 'Ana';
    const p = await getMyProfile();
    for (const c of ['bio', 'karma_total', 'follower_count', 'country_code']) expect(selected.split(', ')).not.toContain(c);
    expect(selected.split(', ')).toContain('profile_privacy');
    expect(fieldsArgs).toEqual({ p_ids: ['me'] });
    // A field member_profiles() leaves blank reads as null, not undefined.
    expect(p).toMatchObject({ bio: 'Botánica', karma_total: 42, follower_count: 3, country_code: null });
  });

  it('a failed profile-field read is no profile (not one with blank counts)', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    fieldsError = { message: 'down' };
    expect(await getMyProfile()).toBeNull();
  });

  it('a member with no name set reads as null, not the username', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    name = null;
    expect((await getMyProfile())?.display_name).toBeNull();
  });

  it('a new account without a profile row yet is null', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = null;
    name = null;
    expect(await getMyProfile()).toBeNull();
  });

  it('a failed name read keeps the rest and says the name is unknown', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    nameError = { message: 'down' };
    const p = await getMyProfile();
    expect(p).toMatchObject({ username: 'ana', timezone: 'UTC', display_name: null, display_name_unread: true });
  });
});

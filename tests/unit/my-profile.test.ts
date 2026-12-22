import { afterEach, describe, expect, it, vi } from 'vitest';

// getMyProfile(): public columns from the table (not the name), private ones
// from get_my_profile(), the name from member_name(). A new account with no
// profile row yet reads as null, and callers fall back to the email.

const getCachedUser = vi.fn();
const calls: string[] = [];
let tableRow: Record<string, unknown> | null = null;
let name: string | null = null;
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
    rpc: (fn: string) => {
      calls.push(`rpc:${fn}`);
      if (fn === 'get_my_profile') return { maybeSingle: async () => ({ data: tableRow ? { id: 'me', timezone: 'UTC' } : null, error: null }) };
      return Promise.resolve({ data: name, error: null });
    },
  }),
}));
const { getMyProfile, invalidateMyProfile } = await import('../../src/lib/my-profile');

afterEach(() => { calls.length = 0; getCachedUser.mockReset(); invalidateMyProfile(); });

describe('getMyProfile', () => {
  it('reads the name through member_name(), not from the table', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    tableRow = { id: 'me', username: 'ana' };
    name = 'Ana Pérez';
    const p = await getMyProfile();
    expect(selected.split(', ')).not.toContain('display_name');
    expect(calls.sort()).toEqual(['from:users', 'rpc:get_my_profile', 'rpc:member_name']);
    expect(p).toMatchObject({ id: 'me', username: 'ana', display_name: 'Ana Pérez', timezone: 'UTC' });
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
});

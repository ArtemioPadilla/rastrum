import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getCachedUser = vi.fn();
const rpc = vi.fn();
vi.mock('../../src/lib/supabase', () => ({ getCachedUser: () => getCachedUser(), getSupabase: () => ({ rpc }) }));
const { memberNames, withMemberNames, findMemberIds } = await import('../../src/lib/member-name');

afterEach(() => { getCachedUser.mockReset(); rpc.mockReset(); });

describe('memberNames', () => {
  it('asks member_names() once for the distinct ids and keeps the names it returns', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    rpc.mockResolvedValue({ data: [{ id: 'a', display_name: 'Ana' }, { id: 'b', display_name: null }], error: null });
    const names = await memberNames(['a', 'b', 'a', null, undefined, 'c']);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('member_names', { p_ids: ['a', 'b', 'c'] });
    expect([...names]).toEqual([['a', 'Ana']]);
  });

  it('asks in batches of 500', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    rpc.mockResolvedValue({ data: [], error: null });
    await memberNames(Array.from({ length: 1201 }, (_, i) => `id${i}`));
    expect(rpc.mock.calls.map(([, a]) => (a as { p_ids: string[] }).p_ids.length)).toEqual([500, 500, 201]);
  });

  it('asks nothing for a visitor, or for no ids', async () => {
    getCachedUser.mockResolvedValue(null);
    expect((await memberNames(['a'])).size).toBe(0);
    getCachedUser.mockResolvedValue({ id: 'me' });
    expect((await memberNames([])).size).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('gives usernames only when the names cannot be read', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await memberNames(['a'])).size).toBe(0);
    warn.mockRestore();
  });

  it('withMemberNames sets each row, null where the name is hidden', async () => {
    getCachedUser.mockResolvedValue({ id: 'me' });
    rpc.mockResolvedValue({ data: [{ id: 'a', display_name: 'Ana' }], error: null });
    const rows = [{ id: 'a', display_name: 'stale' as string | null }, { id: 'b', display_name: 'stale' as string | null }];
    await withMemberNames(rows, (r) => r.id, (r, n) => { r.display_name = n; });
    expect(rows.map((r) => r.display_name)).toEqual(['Ana', null]);
  });

  it('findMemberIds asks find_members() and fails loudly', async () => {
    rpc.mockResolvedValueOnce({ data: [{ id: 'x' }], error: null });
    expect(await findMemberIds('ana', 20)).toEqual(['x']);
    expect(rpc).toHaveBeenCalledWith('find_members', { p_query: 'ana', p_limit: 20 });
    rpc.mockResolvedValueOnce({ data: null, error: new Error('denied') });
    await expect(findMemberIds('ana')).rejects.toThrow('denied');
  });
});

// Names follow each person's setting, which only member_name(s)() and the
// views built on them apply. So no page asks users (or the 30-day leaderboard)
// for display_name, except about the reader's own row.
describe('pages read names through member_names()', () => {
  // community_observers returns the name through member_name(); own-row reads
  // are filtered on the reader's id.
  const allowed = (block: string) => /from\('community_observers'\)/.test(block)
    || /\.eq\('id', (?:user|me|session|uid|viewer|currentUser)[\w.?!]*\)/.test(block);

  it('no column list asks for display_name', () => {
    const files = [
      ...(readdirSync('src/components', { recursive: true }) as string[]).filter((f) => f.endsWith('.astro')).map((f) => join('src/components', f)),
      ...(readdirSync('src/lib', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join('src/lib', f)),
    ];
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\.select\(\s*(['`])([\s\S]*?)\1/g)) {
        if (!/\bdisplay_name\b/.test(m[2])) continue;
        if (allowed(src.slice(Math.max(0, m.index - 160), m.index + m[0].length + 160))) continue;
        offenders.push(`${f}: ${m[2].trim().slice(0, 60)}`);
      }
      for (const m of src.matchAll(/['`]users:\w+\(([^)]*)\)/g)) {
        if (/\bdisplay_name\b/.test(m[1])) offenders.push(`${f}: ${m[0].slice(0, 60)}`);
      }
    }
    expect(offenders, 'ask for usernames, then memberNames() from src/lib/member-name.ts').toEqual([]);
  });
});

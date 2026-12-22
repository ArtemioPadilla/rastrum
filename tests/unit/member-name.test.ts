import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getCachedUser = vi.fn();
vi.mock('../../src/lib/supabase', () => ({ getCachedUser: () => getCachedUser() }));
const { nameColumn } = await import('../../src/lib/member-name');

afterEach(() => getCachedUser.mockReset());

describe('nameColumn', () => {
  it('asks for display_name only when signed in', async () => {
    getCachedUser.mockResolvedValueOnce({ id: 'u1' });
    expect(await nameColumn()).toBe(', display_name');
    getCachedUser.mockResolvedValueOnce(null);
    expect(await nameColumn()).toBe('');
  });

  it('leaves it out when the session cannot be read', async () => {
    getCachedUser.mockRejectedValueOnce(new Error('offline'));
    expect(await nameColumn()).toBe('');
  });
});

describe('screens a visitor can open', () => {
  // Reached only after sign-in, so a fixed display_name is fine there.
  const SIGNED_IN = /^(Console|Admin|Profile(View|Edit|Basic)|Sponsor|Inbox|Watchlist|BlockedUsers|Header|Export)/;
  // community_observers returns the name through member_name(), which applies
  // each member's setting; own-row reads are filtered on the viewer's id.
  const allowed = (block: string) => /from\('community_observers'\)/.test(block)
    || /\.eq\('id', (?:user|me|session|uid|viewer|currentUser)[\w.?!]*\)/.test(block);

  it('never ask for display_name with a fixed column list', () => {
    const files = (readdirSync('src/components', { recursive: true }) as string[])
      .filter((f) => f.endsWith('.astro') && !SIGNED_IN.test(f.split('/').pop()!));
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(join('src/components', f), 'utf8');
      for (const m of src.matchAll(/\.select\(\s*(['`])([\s\S]*?)\1/g)) {
        const list = m[2].replace(/\$\{[^}]*\}/g, '');
        if (!/\bdisplay_name\b/.test(list)) continue;
        if (allowed(src.slice(Math.max(0, m.index - 160), m.index + m[0].length + 160))) continue;
        offenders.push(`${f}: ${list.trim().slice(0, 60)}`);
      }
    }
    expect(offenders, 'use nameColumn() from src/lib/member-name.ts').toEqual([]);
  });
});

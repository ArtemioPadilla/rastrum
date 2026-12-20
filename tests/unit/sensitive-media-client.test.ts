/**
 * #1221: fetchSensitiveFlags must fail closed — a photo whose flags could
 * not be read stays hidden instead of loading.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const result: { data: unknown; error: unknown; throws?: boolean } = { data: [], error: null };
vi.mock('../../src/lib/supabase', () => ({
  getCachedUser: vi.fn(async () => null),
  getSupabase: () => ({
    from: () => ({
      select: () => ({
        in: async () => {
          if (result.throws) throw new Error('offline');
          return { data: result.data, error: result.error };
        },
      }),
    }),
  }),
}));

import { fetchSensitiveFlags } from '../../src/lib/sensitive-media-client';
import { shouldBlur } from '../../src/lib/sensitive-media';

const anon = { id: null, alwaysShow: false };

describe('fetchSensitiveFlags', () => {
  beforeEach(() => { result.data = []; result.error = null; result.throws = false; });

  it('returns the rows it read', async () => {
    result.data = [{ id: 'a', observer_id: 'u', content_sensitive: false, vital_status: 'alive' }];
    const m = await fetchSensitiveFlags(['a']);
    expect(shouldBlur(m.get('a')!, anon)).toBe(false);
  });

  it('marks ids missing from the result as unverified (hidden)', async () => {
    result.data = [{ id: 'a', observer_id: 'u', content_sensitive: false, vital_status: null }];
    const m = await fetchSensitiveFlags(['a', 'b']);
    expect(m.get('b')).toEqual({ unverified: true });
    expect(shouldBlur(m.get('b')!, anon)).toBe(true);
  });

  it('hides everything on a query error or network failure', async () => {
    result.error = { message: 'boom' };
    result.data = [{ id: 'a', content_sensitive: false }];
    expect((await fetchSensitiveFlags(['a'])).get('a')).toEqual({ unverified: true });
    result.error = null;
    result.throws = true;
    expect((await fetchSensitiveFlags(['a'])).get('a')).toEqual({ unverified: true });
  });

  it('makes no request for an empty list', async () => {
    expect((await fetchSensitiveFlags([])).size).toBe(0);
  });
});

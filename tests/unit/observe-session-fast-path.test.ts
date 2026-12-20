/**
 * resolveObserverRef's synchronous fast path reads the session supabase-js
 * persisted under SUPABASE_AUTH_STORAGE_KEY. It used to scan the
 * supabase-js default (sb-*-auth-token), which this client never writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SUPABASE_AUTH_STORAGE_KEY } from '../../src/lib/auth-storage-key';

const getSession = vi.fn();
vi.mock('../../src/lib/supabase', () => ({ getSupabase: () => ({ auth: { getSession } }) }));
vi.mock('../../src/lib/db', () => ({ getDB: vi.fn(), requestPersistentStorage: vi.fn() }));
vi.mock('../../src/lib/sync-events', () => ({ announcePendingCount: vi.fn() }));

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  },
});

const { resolveObserverRef } = await import('../../src/lib/observe');
const session = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 1, user: { id: 'u-1' }, ...extra });

beforeEach(() => {
  store.clear();
  getSession.mockReset();
  getSession.mockResolvedValue({ data: { session: null } });
});

describe('resolveObserverRef fast path', () => {
  it('finds the session under the client storage key without calling getSession()', async () => {
    store.set(SUPABASE_AUTH_STORAGE_KEY, session());
    expect(await resolveObserverRef(50)).toEqual({ kind: 'user', id: 'u-1' });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('keeps a session whose access token expired (offline use; refreshed later)', async () => {
    store.set(SUPABASE_AUTH_STORAGE_KEY, session({ expires_at: 0 }));
    expect(await resolveObserverRef(50)).toEqual({ kind: 'user', id: 'u-1' });
  });

  it('ignores a session without a refresh token and lets getSession() decide', async () => {
    store.set(SUPABASE_AUTH_STORAGE_KEY, session({ refresh_token: '' }));
    expect((await resolveObserverRef(50)).kind).toBe('guest');
    expect(getSession).toHaveBeenCalled();
  });

  it('ignores the supabase-js default key, which this client never reads', async () => {
    store.set('sb-reppvlqejgoqvitturxp-auth-token', session());
    expect((await resolveObserverRef(50)).kind).toBe('guest');
  });
});

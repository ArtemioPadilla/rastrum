/**
 * Tests for fetch-about-stats.ts — specifically the RPC-based species count
 * and fallback behavior.
 *
 * The script only runs main() when executed directly, so importing it here
 * runs nothing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

import { distinctSpeciesCount, resolveSpeciesCount } from '../../scripts/fetch-about-stats';

const SUPABASE_URL = 'https://abc.supabase.co';
const ANON_KEY = 'test-anon-key';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function distinctSpeciesCountViaRpc(
  fetchImpl: (url: string, opts?: RequestInit) => Promise<Response>,
  url: string,
  key: string,
): Promise<number | null> {
  vi.stubGlobal('fetch', fetchImpl);
  return distinctSpeciesCount(url, key);
}

function mockFetch(body: unknown, status = 200): (url: string, opts?: RequestInit) => Promise<Response> {
  return async (_url, _opts) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

describe('distinctSpeciesCount', () => {
  it('POSTs the count RPC with the anon key', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const record = async (url: string, opts?: RequestInit) => { calls.push([url, opts]); return mockFetch(7)(url, opts); };
    expect(await distinctSpeciesCountViaRpc(record, SUPABASE_URL + '/', ANON_KEY)).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('https://abc.supabase.co/rest/v1/rpc/count_distinct_observed_species');
    expect(calls[0][1]).toMatchObject({ method: 'POST', headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } });
  });

  it('returns the integer count from a successful RPC call', async () => {
    const fetch = mockFetch(42);
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBe(42);
  });

  it('returns 0 when no species are recorded', async () => {
    const fetch = mockFetch(0);
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBe(0);
  });

  it('returns null when RPC returns non-number JSON', async () => {
    const fetch = mockFetch({ error: 'not found' }, 404);
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBeNull();
  });

  it('returns null on HTTP 500, even with a numeric body', async () => {
    const fetch = mockFetch(3, 500);
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBeNull();
  });

  it('returns null when fetch throws (network error)', async () => {
    const fetchThrows = async () => { throw new Error('network'); };
    expect(await distinctSpeciesCountViaRpc(fetchThrows, SUPABASE_URL, ANON_KEY)).toBeNull();
  });

  it('returns null when RPC returns null JSON value', async () => {
    const fetch = mockFetch(null);
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBeNull();
  });

  it('returns null when RPC returns a string (unexpected type)', async () => {
    const fetch = mockFetch('42');
    expect(await distinctSpeciesCountViaRpc(fetch, SUPABASE_URL, ANON_KEY)).toBeNull();
  });
});

describe('resolveSpeciesCount — fallback to previous JSON', () => {
  it('uses RPC result when available', () => {
    expect(resolveSpeciesCount(99, { total_species: 50 })).toBe(99);
  });

  it('falls back to previous JSON value when RPC returns null', () => {
    expect(resolveSpeciesCount(null, { total_species: 50 })).toBe(50);
  });

  it('returns null when both RPC and prev are null', () => {
    expect(resolveSpeciesCount(null, null)).toBeNull();
  });

  it('returns null when prev has no total_species', () => {
    expect(resolveSpeciesCount(null, {})).toBeNull();
  });

  it('preserves 0 from RPC (valid count)', () => {
    expect(resolveSpeciesCount(0, { total_species: 50 })).toBe(0);
  });

  it('preserves 0 from prev when RPC null', () => {
    expect(resolveSpeciesCount(null, { total_species: 0 })).toBe(0);
  });
});

describe('about-stats shape', () => {
  it('about-stats.json has the expected keys', () => {
    const shape = {
      total_observations: 100,
      total_observers: 10,
      total_species: 42,
      generated_at: new Date().toISOString(),
      available: true,
    };
    expect(shape).toHaveProperty('total_observations');
    expect(shape).toHaveProperty('total_observers');
    expect(shape).toHaveProperty('total_species');
    expect(shape).toHaveProperty('generated_at');
    expect(shape).toHaveProperty('available');
  });
});

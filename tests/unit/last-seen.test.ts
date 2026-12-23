import { describe, it, expect, vi, afterEach } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { lastSeenLabel } from '../../src/lib/last-seen';
import { parseFilters } from '../../src/lib/community-url';

const S = {
  lastSeenTpl: 'Last seen {when}', today: 'today', yesterday: 'yesterday',
  daysAgoTpl: '{n} days ago', monthsAgoTpl: '{n} months ago', yearsAgoTpl: '{n} years ago',
};
const NOW = Date.parse('2026-12-23T12:00:00Z');

describe('lastSeenLabel', () => {
  it('says when the member was last seen, by day', () => {
    expect(lastSeenLabel('2026-12-23T00:00:00Z', S, NOW)).toBe('Last seen today');
    expect(lastSeenLabel('2026-12-22T00:00:00Z', S, NOW)).toBe('Last seen yesterday');
    expect(lastSeenLabel('2026-12-15T00:00:00Z', S, NOW)).toBe('Last seen 8 days ago');
    expect(lastSeenLabel('2026-08-01T00:00:00Z', S, NOW)).toBe('Last seen 4 months ago');
    expect(lastSeenLabel('2023-12-01T00:00:00Z', S, NOW)).toBe('Last seen 3 years ago');
  });
  it('no date, or one that does not parse, is no line at all: not "never" or "Invalid date"', () => {
    expect(lastSeenLabel(null, S, NOW)).toBeNull();
    expect(lastSeenLabel(undefined, S, NOW)).toBeNull();
    expect(lastSeenLabel('', S, NOW)).toBeNull();
    expect(lastSeenLabel('not a date', S, NOW)).toBeNull();
  });
});

describe('community list "Recent" order', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock('../../src/lib/supabase'); vi.resetModules(); });

  it('asks for members with no date last, and a stable order among equals', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'content-range': '0-0/0' } });
    });
    vi.doMock('../../src/lib/supabase', () => ({ getSupabase: () => createClient('http://pg.test', 'anon-key') }));
    const { loadCommunity } = await import('../../src/lib/community');
    await loadCommunity(parseFilters('sort=last_observation_at'));
    const url = new URL(urls.find((u) => u.includes('/community_observers'))!);
    expect(url.searchParams.get('order')).toBe('last_observation_at.desc.nullslast,id.asc');
  });
});

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/lib/supabase', () => ({
  getSupabase: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { profile_public: true }, error: null }) }) }) }),
  }),
  getCachedUser: async () => ({ id: 'me' }),
}));
vi.mock('../../src/lib/member-profile', () => ({
  memberProfileResult: async (id: string) => ({ data: { id, country_code: 'MX', region_primary: 'Oaxaca' }, error: null }),
}));

const { loadViewerRegion, loadViewerCommunityMeta } = await import('../../src/lib/community');

describe('viewer country and region come from member_profiles()', () => {
  it('loadViewerRegion', async () => {
    expect(await loadViewerRegion()).toEqual({ countryCode: 'MX', regionPrimary: 'Oaxaca' });
  });
  it('loadViewerCommunityMeta', async () => {
    expect(await loadViewerCommunityMeta()).toEqual({ signedIn: true, profilePublic: true, countryCode: 'MX' });
  });
});

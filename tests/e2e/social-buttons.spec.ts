import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Follow and react work end to end on the observation page. Both buttons
// once failed silently: a class list entry with a space made classList
// throw while painting, so no click handler was ever attached.

const OBS_ID = '7d0c9c3e-5a1b-4c2d-9e8f-1a2b3c4d5e6f';
const OWNER = '11111111-1111-4111-8111-111111111111';
const VIEWER = '22222222-2222-4222-8222-222222222222';
const OBS = {
  id: OBS_ID, observed_at: '2026-05-02T18:00:00Z', obscure_level: 'none', state_province: null, habitat: null, weather: null,
  establishment_means: 'wild', observer_id: OWNER, last_material_edit_at: null, is_range_extension: false,
  location_public: null, evidence_type: 'direct_sighting', content_sensitive: false, vital_status: null,
  primary_taxon_id: null, places: null, taxa: null, media_files: [], users: { username: 'ana', profile_public: true },
  identifications: [],
};

async function signedInBackend(page: Page) {
  const calls: string[] = [];
  await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
    access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
    user: { id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' },
  })), VIEWER);
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      const json = (body: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/auth/v1/user') return json({ id: VIEWER, aud: 'authenticated', role: 'authenticated' });
      if (url.pathname === '/functions/v1/follow') { calls.push('follow'); return json({ ok: true, status: 'accepted' }); }
      if (url.pathname === '/functions/v1/react') { calls.push('react'); return json({ ok: true, action: 'inserted' }); }
      if (url.pathname === '/rest/v1/observations') {
        return json((req.headers()['accept'] ?? '').includes('vnd.pgrst.object') ? OBS : [OBS]);
      }
      return json(url.pathname.startsWith('/rest/v1/rpc/') ? null : []);
    },
  );
  await dismissConsent(page);
  return calls;
}

test('Follow: the button shows its state and a click follows', async ({ page }) => {
  const calls = await signedInBackend(page);
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const btn = page.locator('#follow-mount .follow-btn');
  await expect(btn).toHaveAttribute('data-state', 'follow');
  await expect(btn).toHaveText(/Follow/);
  await btn.click();
  await expect(btn).toHaveAttribute('data-state', 'following');
  await expect(btn).toHaveText(/Following/);
  expect(calls).toContain('follow');
});

test('React: a click on a reaction presses it and counts it', async ({ page }) => {
  const calls = await signedInBackend(page);
  const hydrated = page.waitForResponse((r) => r.url().includes('/rest/v1/observation_reactions') && r.url().includes('user_id='));
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const fave = page.locator('#reactions-mount button[data-kind="fave"]');
  await hydrated;
  await expect(fave.locator('.reaction-count')).toHaveText('0');
  await fave.click();
  await expect(fave).toHaveAttribute('aria-pressed', 'true');
  await expect(fave.locator('.reaction-count')).toHaveText('1');
  await expect(fave).toBeEnabled();
  expect(calls).toContain('react');
});

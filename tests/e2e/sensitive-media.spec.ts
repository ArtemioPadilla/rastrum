import { test, expect, type Page } from '@playwright/test';

// #1221 — sensitive observation photos. Drives /share/obs/ end to end with
// mocked Supabase responses: a dead-organism observation must show a
// placeholder (and never request the image) until "Show image", while the
// observer sees their own photo directly.

const OBS_ID = '0b6f2a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const OWNER = '11111111-1111-4111-8111-111111111111';
const PHOTO = 'https://media.e2e.test/sensitive-photo.png';
// 1×1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function mockBackend(page: Page): Promise<{ imageRequests: () => number }> {
  let hits = 0;
  await page.route(PHOTO, (route) => { hits++; return route.fulfill({ status: 200, contentType: 'image/png', body: PNG }); });
  await page.route(/\/auth\/v1\/user/, (route) => {
    const auth = route.request().headers()['authorization'] ?? '';
    if (!auth.includes('mock-jwt-for-e2e-testing')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: OWNER, aud: 'authenticated', role: 'authenticated', email: 'owner@e2e.test' }) });
  });
  await page.route(/\/rest\/v1\//, (route) => {
    const url = new URL(route.request().url());
    const single = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/observations') && url.search.includes(OBS_ID)) {
      const obs = {
        id: OBS_ID, observed_at: '2026-12-01T12:00:00Z', obscure_level: 'none', state_province: 'Oaxaca',
        habitat: null, weather: null, establishment_means: null, observer_id: OWNER, notes: null,
        last_material_edit_at: null, is_range_extension: false, location_public: null, evidence_type: 'direct_sighting',
        content_sensitive: false, vital_status: 'dead', places: null,
        primary_taxon_id: null, taxa: null,
        identifications: [{ id: 'i-1', scientific_name: 'Odocoileus virginianus', is_primary: true, is_research_grade: false, confidence: 0.9, source: 'human', validated_by: null, created_at: '2026-12-01T12:00:00Z' }],
        media_files: [{ id: 'photo-1', url: PHOTO, thumbnail_url: null, is_primary: true, sort_order: 0, deleted_at: null, media_type: 'photo', mime_type: 'image/png' }],
        users: { display_name: 'Owner', username: 'owner', profile_public: true },
      };
      return json(single ? obs : [obs]);
    }
    // The owner's manage panel reads the photos again.
    if (url.pathname.endsWith('/media_files')) {
      return json([{ id: 'photo-1', url: PHOTO, thumbnail_url: null, is_primary: true, sort_order: 0, deleted_at: null, media_type: 'photo', mime_type: 'image/png' }]);
    }
    return single ? route.fulfill({ status: 406, contentType: 'application/json', body: '{}' }) : json([]);
  });
  return { imageRequests: () => hits };
}

test.describe('sensitive photos (#1221)', () => {
  test('a dead-organism photo stays hidden until "Show image"', async ({ page }) => {
    const api = await mockBackend(page);
    await page.goto(`/share/obs/?id=${OBS_ID}`);

    const placeholder = page.locator('[data-photo-hero-blur] [data-sensitive-media]');
    await expect(placeholder).toBeVisible();
    await expect(page.locator('[data-photo-hero]')).toBeHidden();
    await expect(placeholder.locator('img')).toHaveCount(0);
    expect(api.imageRequests()).toBe(0);

    // (i) explains why, in a modal dialog.
    await placeholder.getByRole('button', { name: /why is this image hidden/i }).click();
    const dialog = page.locator('#rastrum-sensitive-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Shows a dead organism');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    expect(api.imageRequests()).toBe(0);

    await placeholder.getByRole('button', { name: 'Show image' }).click();
    const hero = page.locator('[data-photo-hero]');
    await expect(hero).toBeVisible();
    await expect(hero.locator('img')).toHaveAttribute('src', PHOTO);
    await expect(page.locator('[data-photo-hero-blur]')).toBeHidden();
    await expect.poll(() => api.imageRequests()).toBeGreaterThan(0);
  });

  test('the observer sees their own sensitive photo without the placeholder', async ({ page }) => {
    await page.addInitScript((userId: string) => {
      // The app's client uses storageKey 'rastrum-auth-v1' (src/lib/supabase.ts).
      localStorage.setItem('rastrum-auth-v1', JSON.stringify({
        access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh-for-e2e-testing',
        expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
        user: { id: userId, aud: 'authenticated', role: 'authenticated', email: 'owner@e2e.test' },
      }));
    }, OWNER);
    // The owner's manage panel later re-broadcasts the photos, so also record
    // whether a placeholder was *ever* rendered, not just the final state.
    await page.addInitScript(() => {
      (window as unknown as { __sawPlaceholder: boolean }).__sawPlaceholder = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-sensitive-media]')) {
          (window as unknown as { __sawPlaceholder: boolean }).__sawPlaceholder = true;
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await mockBackend(page);
    await page.goto(`/share/obs/?id=${OBS_ID}`);

    await expect(page.locator('[data-photo-hero] img')).toHaveAttribute('src', PHOTO);
    await expect(page.locator('[data-sensitive-media]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __sawPlaceholder: boolean }).__sawPlaceholder)).toBe(false);
  });

  test('"Always show sensitive content" skips the placeholder', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('rastrum.user.onboardingState', JSON.stringify({ version: 1, showSensitiveMedia: true }));
    });
    await mockBackend(page);
    await page.goto(`/share/obs/?id=${OBS_ID}`);
    await expect(page.locator('[data-photo-hero] img')).toHaveAttribute('src', PHOTO);
    await expect(page.locator('[data-sensitive-media]')).toHaveCount(0);
  });
});

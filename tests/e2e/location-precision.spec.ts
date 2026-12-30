/**
 * Approximate by default (about 1 km). Backend mocked; nothing here touches
 * production.
 *   - The observe form offers Approximate / Exact, starting at the
 *     observer's saved default (approximate without one, or signed out).
 *   - Profile → Edit saves the default only once it has been read.
 *   - The observation page says "about 1 km" for the default level and keeps
 *     the sensitive-species sentence for coarser ones.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

const ME = '22222222-2222-4222-8222-222222222222';
const json = (r: Route, body: unknown, status = 200) =>
  r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page: Page, prefs: { status: number; body: unknown }) {
  const writes: unknown[] = [];
  await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
    access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
    user: { id, aud: 'authenticated', role: 'authenticated', email: 'p@e2e.test' },
  })), ME);
  await dismissConsent(page);
  await page.route(/\/auth\/v1\/user/, (r) => json(r, { id: ME, aud: 'authenticated', role: 'authenticated', email: 'p@e2e.test' }));
  await page.route(/\/rest\/v1\//, (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith('/user_location_prefs')) {
      if (r.request().method() === 'POST') {
        writes.push(JSON.parse(r.request().postData() ?? 'null'));
        return r.fulfill({ status: 201, body: '' });
      }
      return json(r, prefs.body, prefs.status);
    }
    if (url.pathname.endsWith('/rpc/get_my_profile')) {
      return json(r, [{ id: ME, preferred_lang: 'en', observer_license: 'CC BY 4.0', timezone: null, birthday: null,
        notification_prefs: {}, last_observation_defaults: {}, surprises_opt_in: true }]);
    }
    if (url.pathname.endsWith('/rpc/member_name')) return json(r, 'Pat');
    if (url.pathname.endsWith('/rpc/member_profiles')) return json(r, [{ id: ME, bio: null, region_primary: null }]);
    if (url.pathname.endsWith('/users') && r.request().method() === 'PATCH') return json(r, []);
    if (url.pathname.endsWith('/users')) {
      return json(r, { id: ME, username: 'pat', display_name: null, bio: null, region_primary: null, avatar_url: null,
        preferred_lang: 'en', observer_license: 'CC BY 4.0', gamification_opt_in: true, hide_from_leaderboards: false,
        country_code: null, country_code_source: null, timezone: null, profile_privacy: {}, profile_public: true });
    }
    return json(r, []);
  });
  return writes;
}

const checked = (page: Page, id: string) => page.locator(`#${id} input[type="radio"]:checked`);

test('signed out, the observe form starts at Approximate (about 1 km)', async ({ page }) => {
  await dismissConsent(page);
  await page.goto('/en/observe/');
  // The location step opens once there is a photo; the field is already set.
  const field = page.locator('#obs2-precision');
  await expect(field).toBeAttached();
  await expect(field).toContainText('Approximate (about 1 km)');
  await expect(field).toContainText('you always see the exact one');
  await expect(checked(page, 'obs2-precision')).toHaveValue('approx');
});

test('the observe form starts at the saved default (es)', async ({ page }) => {
  await signedIn(page, { status: 200, body: { location_precision: 'exact' } });
  await page.goto('/es/observar/');
  await expect(page.locator('#obs2-precision')).toContainText('Aproximada (cerca de 1 km)');
  await expect(checked(page, 'obs2-precision')).toHaveValue('exact');
});

test('Profile → Edit saves the default once read, and not when it could not be read', async ({ page }) => {
  const writes = await signedIn(page, { status: 200, body: null });
  await page.goto('/en/profile/edit/');
  const select = page.locator('#pe-location-precision');
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue('approx');
  await select.selectOption('exact');
  await page.locator('#edit-form button[type="submit"]').first().click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ user_id: ME, location_precision: 'exact' });
});

test('an unread default stays disabled, so a save cannot overwrite it', async ({ page }) => {
  await signedIn(page, { status: 500, body: { message: 'down' } });
  await page.goto('/en/profile/edit/');
  await expect(page.locator('#pe-location-precision')).toBeDisabled();
});

const OBS = '7d0c9c3e-5a1b-4c2d-9e8f-1a2b3c4d5e70';
const obsRow = (obscure_level: string) => ({
  id: OBS, observed_at: '2026-05-02T18:00:00Z', obscure_level, state_province: 'Oaxaca', habitat: null, weather: null,
  establishment_means: 'wild', observer_id: ME, last_material_edit_at: null, is_range_extension: false,
  location_public: null, evidence_type: 'direct_sighting', content_sensitive: false,
  vital_status: null, primary_taxon_id: 't-1', places: null,
  taxa: { slug: 'canis-latrans', scientific_name: 'Canis latrans', common_name_es: 'Coyote', common_name_en: 'Coyote' },
  media_files: [], users: { username: 'ana', profile_public: true },
  identifications: [{ id: 'i-1', scientific_name: 'Canis latrans', is_primary: true, is_research_grade: false, confidence: 0.92,
    source: 'plantnet', validated_by: null, created_at: '2026-05-02T18:00:00Z', validator: null }],
});

for (const [level, approximate, sensitive] of [['1km', true, false], ['0.2deg', false, true], ['none', false, false]] as const) {
  test(`the observation page notes a ${level} location for what it is`, async ({ page }) => {
    await dismissConsent(page);
    await page.route(/\/auth\/v1\//, (r) => json(r, { message: 'no session' }, 401));
    await page.route(/\/rest\/v1\//, (r) => {
      const url = new URL(r.request().url());
      if (!url.pathname.endsWith('/observations')) return json(r, []);
      const one = (r.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
      return json(r, one ? obsRow(level) : [obsRow(level)]);
    });
    await page.goto(`/share/obs/en/?id=${OBS}`);
    await expect(page.locator('#species')).toHaveText('Coyote');
    // The notes sit in the location section, which needs a point to show:
    // what is asserted is which note the page turns on.
    await (approximate ? expect(page.locator('#approximate')).not : expect(page.locator('#approximate'))).toHaveClass(/\bhidden\b/);
    await expect(page.locator('#approximate')).toHaveText('The location is shown about 1 km from where it was observed.');
    await (sensitive ? expect(page.locator('#sensitive')).not : expect(page.locator('#sensitive'))).toHaveClass(/\bhidden\b/);
  });
}

// What the form shows is what is saved: drive the observe flow to the outbox.
async function saveOneObservation(page: Page) {
  await page.evaluate(() => {
    const file = new File([new Uint8Array(2048)], 'call.webm', { type: 'audio/webm' });
    document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
  });
  await page.locator('#obs2-audio-skip-continue').click({ timeout: 15_000 });
  await expect(page.locator('#obs2-post-form')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rastrum:mappicker-save', {
    detail: { id: 'obs2-map', coords: { lat: 19.4326, lng: -99.1332 } },
  })));
  // Hermetic: nothing leaves the machine after this.
  await page.context().setOffline(true);
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  return page.evaluate(() => new Promise<Array<{ data: { locationPrecision?: string } }>>((resolve, reject) => {
    const req = indexedDB.open('rastrum-v1');
    req.onsuccess = () => {
      const all = req.result.transaction('observations', 'readonly').objectStore('observations').getAll();
      all.onsuccess = () => { resolve(all.result); req.result.close(); };
      all.onerror = () => reject(all.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

test('the default could not be read: the form shows Approximate and saves approximate', async ({ page }) => {
  // The saved default is exact, but its read fails (as offline would).
  await signedIn(page, { status: 503, body: { message: 'unavailable' } });
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  await expect(checked(page, 'obs2-precision')).toHaveValue('approx');
  const rows = await saveOneObservation(page);
  expect(rows).toHaveLength(1);
  expect(rows[0].data.locationPrecision).toBe('approx');
});

test('a read exact default is shown and saved as exact', async ({ page }) => {
  await signedIn(page, { status: 200, body: { location_precision: 'exact' } });
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  await expect(checked(page, 'obs2-precision')).toHaveValue('exact');
  const rows = await saveOneObservation(page);
  expect(rows[0].data.locationPrecision).toBe('exact');
});

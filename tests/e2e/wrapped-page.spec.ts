import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Wrapped is always the signed-in person's own: the page asks for a year with
// its token and never names a person. Every card shows the payload the
// function returns, in the page's language.

const VIEWER = '00000000-0000-4000-8000-0000000000e3';
const PAYLOAD = {
  version: 2, year: 2025, total_observations: 1234, total_species: 87,
  top_species: [
    { scientific_name: 'Ara macao', common_name_es: 'Guacamaya roja', common_name_en: 'Scarlet macaw', count: 41, thumbnail_url: 'https://media.rastrum.org/t/ara.jpg' },
    { scientific_name: 'Quercus rugosa', common_name_es: 'Encino', common_name_en: null, count: 12, thumbnail_url: null },
  ],
  habitats: [{ habitat: 'bosque', count: 30 }, { habitat: 'selva', count: 15 }],
  longest_streak_days: 19, first_obs_date: '2025-01-03T15:00:00Z', last_obs_date: '2025-12-20T15:00:00Z',
  top_photo_url: 'https://media.rastrum.org/o/top.jpg', top_photo_obs_id: '3f1c2b9a-6d4e-4f7a-9b2c-0e8d7a6b5c42',
  dwc_export_count: 3, threatened_species_count: 2, peak_hour: 7, generated_at: '2025-12-21T00:00:00Z',
};

async function backend(page: Page, opts: { status?: number } = {}) {
  const asked: URL[] = [];
  await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
    access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
    user: { id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' },
  })), VIEWER);
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.endsWith('/auth/v1/user')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: VIEWER, aud: 'authenticated', role: 'authenticated' }) });
      }
      if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
      if (url.pathname === '/functions/v1/generate-wrapped') {
        asked.push(url);
        expect(route.request().headers()['authorization']).toBe('Bearer mock-jwt-for-e2e-testing');
        return route.fulfill({
          status: opts.status ?? 200, contentType: 'application/json',
          body: opts.status ? '"Could not build Wrapped"' : JSON.stringify(PAYLOAD),
        });
      }
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await dismissConsent(page);
  return asked;
}

const speciesRows = (page: Page) => page.locator('#w-top-species li');

test('English: every card shows the year\'s figures, and the request names no person', async ({ page }) => {
  const asked = await backend(page);
  await page.goto('/en/profile/wrapped/?year=2025');
  await expect(page.locator('#wrapped-cards')).toBeVisible();
  expect(asked).toHaveLength(1);
  expect(asked[0].searchParams.get('year')).toBe('2025');
  expect(asked[0].searchParams.has('user_id')).toBe(false);
  expect([...asked[0].searchParams.keys()]).toEqual(['year']);

  await expect(page.locator('#w-total-obs')).toHaveText('1,234');
  await expect(page.locator('#w-total-spp')).toHaveText('87');
  await expect(speciesRows(page)).toHaveCount(2);
  await expect(speciesRows(page).nth(0)).toContainText('Ara macao');
  await expect(speciesRows(page).nth(0)).toContainText('Scarlet macaw');
  await expect(speciesRows(page).nth(0)).toContainText('41×');
  await expect(speciesRows(page).nth(0).locator('img')).toHaveAttribute('src', 'https://media.rastrum.org/t/ara.jpg');
  await expect(speciesRows(page).nth(1).locator('img')).toHaveCount(0);
  await expect(page.locator('#w-habitats')).toContainText('bosque');
  await expect(page.locator('#w-habitats')).toContainText('selva');
  await expect(page.locator('#w-streak')).toHaveText('19');
  await expect(page.locator('#w-first-obs')).toHaveText('1/3/2025');
  await expect(page.locator('#w-top-photo')).toHaveAttribute('src', 'https://media.rastrum.org/o/top.jpg');
  await expect(page.locator('#w-top-photo-link')).toHaveAttribute('href', `/share/obs/?id=${PAYLOAD.top_photo_obs_id}`);
  await expect(page.locator('#w-no-photo')).toBeHidden();
  await expect(page.locator('#w-dwc-count')).toHaveText('3');
  await expect(page.locator('#w-threatened-count')).toHaveText('2');
});

test('Spanish: the same figures in Spanish, with Spanish common names', async ({ page }) => {
  const asked = await backend(page);
  await page.goto('/es/perfil/wrapped/?year=2025');
  await expect(page.locator('#wrapped-cards')).toBeVisible();
  expect([...asked[0].searchParams.keys()]).toEqual(['year']);
  await expect(page.locator('#w-total-obs')).toHaveText('1,234');
  await expect(speciesRows(page).nth(0)).toContainText('Guacamaya roja');
  await expect(speciesRows(page).nth(1)).toContainText('Encino');
  await expect(page.locator('#w-first-obs')).toHaveText('3/1/2025');
  await expect(page.locator('#w-dwc-count')).toHaveText('3');
});

test('a failed build shows the error, not empty cards', async ({ page }) => {
  await backend(page, { status: 500 });
  await page.goto('/en/profile/wrapped/?year=2025');
  await expect(page.locator('#wrapped-error')).toBeVisible();
  await expect(page.locator('#wrapped-cards')).toBeHidden();
});

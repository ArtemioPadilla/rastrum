import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Explore → Recent's distance filter, in the real page: rows are judged by
// location_public; the reader's own location comes from sessionStorage and
// never reaches a URL.
const CDMX = { lat: 19.4326, lng: -99.1332 };
const north = (km: number) => ({ type: 'Point', coordinates: [CDMX.lng, CDMX.lat + km / 111.19] });

const row = (id: string, location_public: unknown) => ({
  id, observed_at: '2026-12-20T10:00:00Z', state_province: null, observer_id: 'u1',
  content_sensitive: false, vital_status: null, location_public,
  identifications: [{ scientific_name: `Species ${id}`, is_primary: true, is_research_grade: false, confidence: 0.9, taxa: null }],
  media_files: [], users: null,
});
const ROWS = [row('near-3km', north(3)), row('far-40km', north(40)), row('no-public-point', null)];

async function backend(page: Page, rows: unknown[] = ROWS) {
  const requested: string[] = [];
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      requested.push(url.href);
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) {
        return route.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' });
      }
      if (url.pathname === '/rest/v1/observations') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) });
      }
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await page.addInitScript((loc) => {
    sessionStorage.setItem('rastrum.user_location', JSON.stringify({ ...loc, ts: Date.now() }));
  }, CDMX);
  await dismissConsent(page);
  return requested;
}

const card = (page: Page, id: string) => page.locator(`.er-list a[href*="?id=${id}"]`);

test('distance filter keeps only observations whose public point is within the radius', async ({ page }) => {
  const requested = await backend(page);
  await page.goto('/en/explore/recent/');
  await expect(card(page, 'near-3km')).toHaveCount(1);
  await expect(card(page, 'far-40km')).toHaveCount(1);

  await page.locator('.er-dist-btn[data-km="5"]').click();
  await expect(card(page, 'near-3km')).toHaveCount(1);
  await expect(card(page, 'far-40km')).toHaveCount(0);
  await expect(card(page, 'no-public-point')).toHaveCount(0);

  await page.locator('.er-dist-btn[data-km="50"]').click();
  await expect(card(page, 'far-40km')).toHaveCount(1);
  await expect(card(page, 'no-public-point')).toHaveCount(0);

  await page.locator('.er-dist-btn[data-km=""]').click();
  await expect(card(page, 'no-public-point')).toHaveCount(1);

  const observations = requested.filter((u) => u.includes('/rest/v1/observations'));
  expect(observations.some((u) => u.includes('location_public'))).toBe(true);
  for (const u of [page.url(), ...requested]) {
    expect(u).not.toContain(String(CDMX.lat));
    expect(u).not.toContain(String(CDMX.lng));
  }
});

test('a radius with nothing in it says so instead of showing a blank list', async ({ page }) => {
  await backend(page, [row('far-40km', north(40))]);
  await page.goto('/en/explore/recent/');
  await expect(card(page, 'far-40km')).toHaveCount(1);
  await expect(page.locator('.er-empty')).toBeHidden();
  await page.locator('.er-dist-btn[data-km="5"]').click();
  await expect(card(page, 'far-40km')).toHaveCount(0);
  await expect(page.locator('.er-empty')).toBeVisible();
  await page.locator('.er-dist-btn[data-km=""]').click();
  await expect(page.locator('.er-empty')).toBeHidden();
});

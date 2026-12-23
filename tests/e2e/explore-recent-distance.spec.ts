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

// Page size of the feed (ExploreRecentView PAGE_SIZE): a full page means more may follow.
const farPage = (from: number) => Array.from({ length: 20 }, (_, i) => row(`far-${from + i}`, north(40)));

async function pagedBackend(page: Page, pages: Array<unknown[] | 'fail'>, delayFirstMs = 0) {
  const observationReads: string[] = [];
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    async (route) => {
      const url = new URL(route.request().url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 401, body: '{}' });
      if (url.pathname === '/rest/v1/observations') {
        const n = observationReads.length;
        observationReads.push(url.href);
        if (n === 0 && delayFirstMs) await new Promise((r) => setTimeout(r, delayFirstMs));
        const p = pages[Math.min(n, pages.length - 1)];
        return p === 'fail'
          ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"XX000","message":"boom"}' })
          : route.fulfill({ contentType: 'application/json', body: JSON.stringify(p) });
      }
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await page.addInitScript((loc) => {
    sessionStorage.setItem('rastrum.user_location', JSON.stringify({ ...loc, ts: Date.now() }));
  }, CDMX);
  await dismissConsent(page);
  return observationReads;
}

test('with a radius, a failed next page stops the reading instead of retrying in a loop', async ({ page }) => {
  const reads = await pagedBackend(page, [farPage(0), 'fail']);
  await page.goto('/en/explore/recent/');
  await expect(card(page, 'far-0')).toHaveCount(1);
  await page.locator('.er-dist-btn[data-km="5"]').click();
  await expect(page.locator('#er-load-error')).toBeVisible();
  await page.waitForTimeout(500);
  expect(reads).toHaveLength(2);
});

test('a radius picked while the first page loads still reads on to find something near', async ({ page }) => {
  const reads = await pagedBackend(page, [farPage(0), [row('near-later', north(2))]], 800);
  await page.goto('/en/explore/recent/');
  await page.locator('.er-dist-btn[data-km="5"]').click();
  await expect(card(page, 'near-later')).toHaveCount(1);
  expect(reads).toHaveLength(2);
});

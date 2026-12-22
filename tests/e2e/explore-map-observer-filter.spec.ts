import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Explore → Map's observer filter matches the username Explore → Recent
// would show for each observation (src/lib/observer-handle.ts): a private
// profile, or one visible to signed-in readers only, has no handle for this
// signed-out reader and so is never found by name.

const point = (id: string, lng: number, users: unknown) => ({
  id, location_public: { type: 'Point', coordinates: [lng, 19.4] }, obscure_level: 'none',
  observed_at: '2026-12-20T10:00:00Z', observer_id: `u-${id}`, content_sensitive: false, vital_status: null,
  taxa: { kingdom: 'Plantae' }, identifications: [{ scientific_name: `Species ${id}`, is_primary: true }],
  media_files: [], users,
});
const ana = { username: 'ana_campo', profile_public: true, profile_privacy: { real_name: 'public' } };
const bea = { username: 'bea_privada', profile_public: true, profile_privacy: { real_name: 'private' } };
const ceci = { username: 'ceci_cuenta', profile_public: true, profile_privacy: { real_name: 'signed_in' } };
const dan = { username: 'dan_legacy', profile_public: true, profile_privacy: null };
const POINTS = [
  point('a1', -99.1, ana), point('a2', -99.2, ana),
  point('b1', -99.3, bea),
  point('c1', -99.4, ceci),
  point('d1', -99.5, dan), point('d2', -99.6, dan), point('d3', -99.7, dan),
];

async function setup(page: Page) {
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      // The basemap style host: an empty style lets the map load with no tiles.
      if (url.hostname.includes('openfreemap')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [] }) });
      }
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
      if (url.pathname === '/rest/v1/observations') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(POINTS) });
      }
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await page.addInitScript(() => {
    (window as unknown as { __counts: number[] }).__counts = [];
    document.addEventListener('rastrum:time-slider-count', (e) => {
      (window as unknown as { __counts: number[] }).__counts.push((e as CustomEvent<{ count: number }>).detail.count);
    });
  });
  await dismissConsent(page);
}

const lastCount = (page: Page) => page.evaluate(() => {
  const c = (window as unknown as { __counts: number[] }).__counts;
  return c[c.length - 1];
});

async function filterBy(page: Page, observer: string) {
  await page.locator('#explore-filter-details').evaluate((d) => { (d as HTMLDetailsElement).open = true; });
  await page.locator('#ef-observer').fill(observer);
  await page.locator('#explore-filter-form [type="submit"]').click();
}

test('a name keeps that observer\'s points and drops the others', async ({ page }) => {
  await setup(page);
  await page.goto('/en/explore/map/');
  await expect.poll(() => lastCount(page), { timeout: 20_000 }).toBe(POINTS.length);
  await filterBy(page, '@ana_campo');
  await expect.poll(() => lastCount(page)).toBe(2);
  await filterBy(page, 'dan');
  await expect.poll(() => lastCount(page)).toBe(3);
});

test('a private profile, or one shown to signed-in readers only, is not found by name', async ({ page }) => {
  await setup(page);
  await page.goto('/en/explore/map/');
  await expect.poll(() => lastCount(page), { timeout: 20_000 }).toBe(POINTS.length);
  await filterBy(page, 'bea_privada');
  await expect.poll(() => lastCount(page)).toBe(0);
  await filterBy(page, 'ceci_cuenta');
  await expect.poll(() => lastCount(page)).toBe(0);
});

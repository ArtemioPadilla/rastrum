import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Places and leaderboards: a failed read is said plainly, with a "Try
// again" that re-reads, never "no places", "place not found", "nobody yet"
// or the database's own message.

const LEAK = 'permission denied for relation secret_table';
const PLACE = {
  id: 'p-1', slug: 'oaxaca', name: 'Oaxaca', place_type: 'state', source: 'inegi', state_province: null,
  country_code: 'MX', description: null, obs_count: 3, species_count: 2, observer_count: 1,
  first_obs_at: null, last_obs_at: null, geometry_geojson: null, centroid_geojson: null,
};

/** Supabase answers 500 for any path `down` matches (until cleared), otherwise `rows[path]`, [] or null. */
async function backend(page: Page, down: { re: RegExp | null }, rows: Record<string, unknown> = {}) {
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
      const path = url.pathname.replace(/^\/rest\/v1\//, '');
      if (down.re?.test(path)) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
      }
      const body = path in rows ? rows[path] : (path.startsWith('rpc/') ? null : []);
      return route.fulfill({ contentType: 'application/json', headers: { 'content-range': '0-0/0' }, body: JSON.stringify(body) });
    },
  );
  await dismissConsent(page);
}

async function failedThenRetried(page: Page, block: string, down: { re: RegExp | null }) {
  const el = page.locator(block);
  await expect(el).toBeVisible();
  await expect(el).toHaveAttribute('role', 'alert');
  await expect(page.locator('body')).not.toContainText(LEAK);
  down.re = null;
  await el.getByRole('button').click();
  await expect(el).toBeHidden();
}

test('places index: a failed read is not "no places"', async ({ page }) => {
  const down = { re: /^places$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/explore/places/');
  await expect(page.locator('#places-empty')).toBeHidden();
  await failedThenRetried(page, '#places-load-error', down);
  await expect(page.locator('#places-empty')).toBeVisible();
});

test('place page: a failed read is not "place not found"', async ({ page }) => {
  const down = { re: /^rpc\/place_geojson_by_slug$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/explore/places/?slug=oaxaca');
  await expect(page.locator('#place-error')).toBeHidden();
  await failedThenRetried(page, '#place-load-error', down);
  await expect(page.locator('#place-error')).toBeVisible();
});

test('place page: recent observations that could not be read are not "no observations"', async ({ page }) => {
  const down = { re: /^observations$/ as RegExp | null };
  await backend(page, down, { 'rpc/place_geojson_by_slug': PLACE });
  await page.goto('/en/explore/places/?slug=oaxaca');
  await expect(page.locator('#place-name')).toHaveText('Oaxaca');
  await expect(page.locator('#recent-empty')).toBeHidden();
  await failedThenRetried(page, '#place-recent-load-error', down);
  await expect(page.locator('#recent-empty')).toBeVisible();
});

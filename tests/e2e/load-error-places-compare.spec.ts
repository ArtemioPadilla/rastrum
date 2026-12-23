import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Comparing two places: a read that fails is said plainly with a "Try
// again", never "could not find" or "no species yet"; and the English and
// Spanish pages are the same page.

const LEAK = 'permission denied for relation secret_table';
const place = (slug: string, name: string) => ({
  id: `id-${slug}`, slug, name, obs_count: 3, species_count: 2, observer_count: 1, geometry_geojson: null, centroid_geojson: null,
});

async function backend(page: Page, down: { re: RegExp | null }) {
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      const path = url.pathname.replace(/^\/rest\/v1\//, '');
      if (down.re?.test(path)) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
      }
      const json = (b: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(b) });
      if (path === 'rpc/place_geojson_by_slug') {
        const slug = JSON.parse(req.postData() ?? '{}').p_slug;
        return json(slug === 'missing' ? null : place(slug, slug === 'a' ? 'Oaxaca' : 'Chiapas'));
      }
      if (path === 'rpc/place_top_species') return json([{ scientific_name: 'Canis latrans', obs_count: 2 }]);
      if (path === 'places') return json([{ slug: 'oax', name: 'Oaxaca', place_type: 'state', obs_count: 3 }]);
      return json([]);
    },
  );
  await dismissConsent(page);
}

for (const path of ['/en/explore/places/compare/', '/es/explorar/lugares/comparar/']) {
  test(`${path}: places that could not be read are not "could not find"`, async ({ page }) => {
    const down = { re: /^rpc\/place_geojson_by_slug$/ as RegExp | null };
    await backend(page, down);
    await page.goto(`${path}?a=a&b=b`);
    const block = page.locator('#compare-load-error');
    await expect(block).toBeVisible();
    await expect(page.locator('#compare-error')).toBeHidden();
    await expect(page.locator('body')).not.toContainText(LEAK);
    down.re = null;
    await block.getByRole('button').click();
    await expect(block).toBeHidden();
    await expect(page.locator('#name-a')).toHaveText('Oaxaca');
    await expect(page.locator('#species-a')).toContainText('Canis latrans');
  });

  test(`${path}: top species that could not be read are not "no species yet"`, async ({ page }) => {
    const down = { re: /^rpc\/place_top_species$/ as RegExp | null };
    await backend(page, down);
    await page.goto(`${path}?a=a&b=b`);
    const block = page.locator('#compare-species-load-error');
    await expect(block).toBeVisible();
    await expect(page.locator('#species-a li')).toHaveCount(0);
    down.re = null;
    await block.getByRole('button').click();
    await expect(page.locator('#species-a')).toContainText('Canis latrans');
  });

  test(`${path}: a place that does not exist says so`, async ({ page }) => {
    await backend(page, { re: null });
    await page.goto(`${path}?a=a&b=missing`);
    await expect(page.locator('#compare-error')).toBeVisible();
    await expect(page.locator('#compare-load-error')).toBeHidden();
  });

  test(`${path}: suggestions fill in the place to compare`, async ({ page }) => {
    await backend(page, { re: null });
    await page.goto(path);
    await page.locator('#slug-a').fill('Oax');
    await page.locator('#ac-a li').first().dispatchEvent('mousedown');
    await expect(page.locator('#slug-a')).toHaveValue('Oaxaca');
    await expect(page.locator('#slug-a')).toHaveAttribute('data-slug', 'oax');
  });

  test(`${path}: a typed name alone does not enable Compare`, async ({ page }) => {
    await backend(page, { re: null });
    await page.goto(path);
    await page.locator('#slug-a').fill('Oaxaca');
    await page.locator('#slug-b').fill('Chiapas');
    await expect(page.locator('#compare-btn')).toBeDisabled();
  });
}

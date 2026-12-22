import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// A failed load says so, with a "Try again" that re-runs it, instead of an
// empty page that looks like "nothing here"; and no database text reaches
// the visitor. Supabase REST answers 500 (with a telltale message) until the
// test flips it to an empty success.

const LEAK = 'permission denied for relation secret_table';

// The explore map only queries once MapLibre fires `load`, which needs a style.
const STUB_STYLE = JSON.stringify({
  version: 8,
  sources: { stub: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
  layers: [{ id: 'stub', type: 'circle', source: 'stub' }],
});

async function failThenRecover(page: Page, failing: RegExp) {
  let down = true;
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'tiles.openfreemap.org' && url.pathname.startsWith('/styles/')) {
        return route.fulfill({ contentType: 'application/json', body: STUB_STYLE });
      }
      if (url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/rest/v1/')) {
        if (down && failing.test(url.pathname)) {
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
        }
        return route.fulfill({ contentType: 'application/json', body: '[]' });
      }
      return route.abort();
    },
  );
  return () => { down = false; };
}

const CASES = [
  { name: 'explore map', path: '/en/explore/map/', block: '#map-load-error', failing: /^\/rest\/v1\/observations$/ },
  { name: 'recent observations', path: '/es/explorar/recientes/', block: '#er-load-error', failing: /^\/rest\/v1\/observations$/ },
  { name: 'species grid', path: '/en/explore/species/', block: '#es-load-error', failing: /^\/rest\/v1\/mv_taxon_obs_counts$/ },
];

for (const c of CASES) {
  test(`${c.name}: a failed load is shown and "Try again" re-runs it`, async ({ page }) => {
    const recover = await failThenRecover(page, c.failing);
    await dismissConsent(page);
    await page.goto(c.path);
    const block = page.locator(c.block);
    await expect(block).toBeVisible();
    await expect(block).toHaveAttribute('role', 'alert');
    await expect(page.locator('body')).not.toContainText(LEAK);
    recover();
    await block.getByRole('button').click();
    await expect(block).toBeHidden();
  });
}

test('species hero shows "—", not 0, for numbers it could not read', async ({ page }) => {
  await failThenRecover(page, /^\/rest\/v1\/(mv_platform_stats|featured_species_current|mv_taxon_obs_counts)$/);
  await dismissConsent(page);
  await page.goto('/en/explore/species/');
  await expect(page.locator('#es-load-error')).toBeVisible();
  const counters = page.locator('[data-es-hero-row] .text-3xl');
  await expect(counters.first()).toHaveText('—');
  await expect(counters).not.toContainText(['0']);
});

import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// "Show areas" used to be absolutely positioned at the explore map's
// top-right, on top of MapLibre's zoom "+", so only "−" was reachable; on the
// community map the anon sign-in hint (desktop) and the fixed report-issue
// button (phone) covered the attribution "i". These assert every map control
// is the topmost element at its own centre (so a click or tap lands on it)
// and that keyboard focus moves through them.
//
// The remote basemap style is replaced with a minimal one (one attributed
// source, so the attribution button renders) and Supabase REST reads answer
// offline, so each map's `load` handler runs without third-party hosts.

const STUB_STYLE = JSON.stringify({
  version: 8,
  sources: { stub: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: 'Stub' } },
  layers: [{ id: 'stub', type: 'circle', source: 'stub' }],
});
// One anonymous-visible observer, so the community map renders (and shows its
// sign-in hint) instead of the empty state.
const OBSERVER_ROW = JSON.stringify([{
  id: '00000000-0000-0000-0000-000000000001', country_code: 'MX', is_expert: false,
  observation_count: 3, species_count: 2, obs_count_7d: 1, obs_count_30d: 2,
}]);

async function stubNetwork(page: Page) {
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'tiles.openfreemap.org' && url.pathname.startsWith('/styles/')) {
        return route.fulfill({ contentType: 'application/json', body: STUB_STYLE });
      }
      if (url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/rest/v1/')) {
        const body = url.pathname.startsWith('/rest/v1/community_observers') ? OBSERVER_ROW : '[]';
        return route.fulfill({ contentType: 'application/json', body });
      }
      return route.abort();
    },
  );
}

/** Selectors whose centre point does not hit the element itself. */
async function coveredControls(page: Page, selectors: string[]) {
  return page.evaluate((sels) => sels.filter((sel) => {
    const el = document.querySelector(sel);
    if (!el) return true;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return true;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !hit || !el.contains(hit);
  }), selectors);
}

const MAPLIBRE_CONTROLS = [
  '.maplibregl-ctrl-zoom-in',
  '.maplibregl-ctrl-zoom-out',
  '.maplibregl-ctrl-attrib-button',
];
const CONTROLS = [...MAPLIBRE_CONTROLS, '#places-layer-toggle'];

const VIEWPORTS = [
  { name: 'desktop', use: { viewport: { width: 1280, height: 900 } } },
  { name: 'phone', use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
] as const;

for (const vp of VIEWPORTS) {
  test.describe(`map controls (${vp.name})`, () => {
    test.use(vp.use);

    for (const [lang, path] of [['en', '/en/explore/map/'], ['es', '/es/explorar/mapa/']] as const) {
      test(`zoom and "Show areas" do not overlap (${lang})`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await stubNetwork(page);
        await dismissConsent(page);
        await page.goto(path);

        const toggle = page.locator('#places-layer-toggle');
        const zoomIn = page.locator('.maplibregl-ctrl-zoom-in');
        await expect(toggle).toBeVisible({ timeout: 20_000 });
        await expect(zoomIn).toBeVisible();

        expect(await coveredControls(page, CONTROLS)).toEqual([]);

        // Inside a .maplibregl-ctrl, MapLibre's button:hover tint (#0000000d)
        // outranks bg-white; the toggle must stay opaque over the tiles.
        if (vp.name === 'desktop') {
          // transition-colors would otherwise report the pre-hover colour.
          await page.addStyleTag({ content: '*{transition:none!important}' });
          await toggle.hover();
          expect(await toggle.evaluate((b) => getComputedStyle(b).backgroundColor)).toBe('rgb(255, 255, 255)');
        }

        // Pointer / touch: Playwright refuses a click or tap whose target point
        // is intercepted, and the old overlap would have flipped the toggle.
        if (vp.name === 'phone') await zoomIn.tap();
        else await zoomIn.click();
        await expect(toggle).toHaveAttribute('data-active', 'false');

        // Keyboard: the zoom buttons and "Show areas" share one tab sequence.
        await zoomIn.focus();
        await page.keyboard.press('Tab');
        await expect(page.locator('.maplibregl-ctrl-zoom-out')).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(toggle).toBeFocused();

        expect(errors).toEqual([]);
      });
    }

    for (const [lang, path] of [['en', '/en/community/map/'], ['es', '/es/comunidad/mapa/']] as const) {
      test(`community map controls are not covered (${lang})`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await stubNetwork(page);
        await dismissConsent(page);
        await page.goto(path);

        await expect(page.locator('#cm-sign-in-hint')).toBeVisible({ timeout: 20_000 });
        await expect(page.locator('.maplibregl-ctrl-attrib-button')).toBeVisible();

        expect(await coveredControls(page, MAPLIBRE_CONTROLS)).toEqual([]);

        // The "i" button toggles the attribution text; the press must reach it.
        const attrib = page.locator('.maplibregl-ctrl-attrib-button');
        const panel = page.locator('.maplibregl-ctrl-attrib');
        const wasShown = /maplibregl-compact-show/.test((await panel.getAttribute('class')) ?? '');
        if (vp.name === 'phone') await attrib.tap();
        else await attrib.click();
        if (wasShown) await expect(panel).not.toHaveClass(/maplibregl-compact-show/);
        else await expect(panel).toHaveClass(/maplibregl-compact-show/);

        expect(errors).toEqual([]);
      });
    }
  });
}

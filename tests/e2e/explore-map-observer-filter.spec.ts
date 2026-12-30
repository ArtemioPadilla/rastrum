import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';
import { injectMockSession } from './fixtures/auth';
import { seedOutbox } from './fixtures/outbox';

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

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const ME_PROFILE = { id: ME, username: 'e2e_tester', profile_public: false, profile_privacy: { real_name: 'private' } };

async function setup(page: Page, opts: { signedIn?: boolean; points?: unknown[] } = {}) {
  const points = opts.points ?? POINTS;
  if (opts.signedIn) {
    await injectMockSession(page, { role: 'authenticated' });
    // The welcome tour would cover the filter panel.
    await page.addInitScript(() => localStorage.setItem('rastrum.onboarding.seen', 'v1'));
  }
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      // The basemap style host: an empty style lets the map load with no tiles.
      if (url.hostname.includes('openfreemap')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [] }) });
      }
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (opts.signedIn && url.pathname === '/auth/v1/user') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }) });
      }
      if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
      if (url.pathname === '/rest/v1/observations') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(points) });
      }
      if (opts.signedIn && (url.pathname === '/rest/v1/users' || url.pathname === '/rest/v1/rpc/get_my_profile'
                            || url.pathname === '/rest/v1/rpc/member_profiles')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify([ME_PROFILE]) });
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

test('a signed-in observer\'s own name finds their points, unsynced ones included', async ({ page }) => {
  const mine = { ...point('m1', -99.8, { username: 'e2e_tester', profile_public: false, profile_privacy: { real_name: 'private' } }), observer_id: ME };
  const points = [...POINTS, mine];
  await setup(page, { signedIn: true, points });
  await page.goto('/en/explore/map/');
  await expect.poll(() => lastCount(page), { timeout: 20_000 }).toBe(points.length);
  const waiting = (id: string, owner: string | null, lng: number) => ({
    id, observer_kind: owner ? 'user' : 'guest', sync_status: 'pending', created_at: '2026-12-21T00:00:00Z',
    data: { observerRef: owner ? { kind: 'user', id: owner } : { kind: 'guest', id: 'guest-1' }, location: { lat: 19.4, lng }, createdAt: '2026-12-21T00:00:00Z' },
  });
  await seedOutbox(page, { observations: [
    waiting('local-1', ME, -98.1), waiting('local-2', ME, -98.2),
    waiting('theirs', 'someone-else', -98.3), waiting('guest', null, -98.4),
  ] });
  await page.reload();
  // The other account's waiting row is not on the map at all; the guest row
  // is, but it is nobody's, so the viewer's name does not find it.
  await expect.poll(() => lastCount(page), { timeout: 20_000 }).toBe(points.length + 3);
  await filterBy(page, '@e2e_tester');
  await expect.poll(() => lastCount(page)).toBe(3);
  // Signed in, a signed-in-only profile is found; a private one still is not.
  await filterBy(page, 'ceci_cuenta');
  await expect.poll(() => lastCount(page)).toBe(1);
  await filterBy(page, 'bea_privada');
  await expect.poll(() => lastCount(page)).toBe(0);
});

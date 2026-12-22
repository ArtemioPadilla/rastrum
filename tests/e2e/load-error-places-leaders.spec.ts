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

test('leaderboard: a failed read is not an empty ranking', async ({ page }) => {
  const down = { re: /^(community_observers|karma_leaderboard\w*|follows|user_expertise)$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/community/leaderboard/');
  await expect(page.locator('#leaderboard-empty')).toBeHidden();
  await failedThenRetried(page, '#leaderboard-load-error', down);
  await expect(page.locator('#leaderboard-empty')).toBeVisible();
});

test('observers: a failed read is not "nobody matches"', async ({ page }) => {
  const down = { re: /^(community_observers|rpc\/community_observers\w*)$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/community/observers/');
  await expect(page.locator('#community-empty')).toBeHidden();
  await failedThenRetried(page, '#community-load-error', down);
  await expect(page.locator('#community-empty')).toBeVisible();
});

test('leaderboard experts: a taxon picker that could not be filled is not "no experts"', async ({ page }) => {
  const down = { re: /^user_expertise$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/community/leaderboard/?view=experts');
  await expect(page.locator('#leaderboard-empty')).toBeHidden();
  await failedThenRetried(page, '#leaderboard-load-error', down);
  await expect(page.locator('#leaderboard-empty')).toBeVisible();
});

async function signedIn(page: Page, usersDown: boolean) {
  const ME = '22222222-2222-4222-8222-222222222222';
  await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
    access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
    user: { id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' },
  })), ME);
  await backend(page, { re: usersDown ? /^users$/ : null }, { users: [{ profile_public: true, country_code: null }] });
  // Registered after the backend's catch-all, so it answers first.
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
}

test('observers: a signed-in person without a country is invited to set one', async ({ page }) => {
  await signedIn(page, false);
  await page.goto('/en/community/observers/');
  await expect(page.locator('#cf-country-cta')).toBeVisible();
});

test('observers: unknown viewer settings do not ask them to set their country', async ({ page }) => {
  const usersRead = page.waitForResponse((r) => r.url().includes('/rest/v1/users?') && r.status() === 500);
  await signedIn(page, true);
  await page.goto('/en/community/observers/');
  await usersRead;
  await expect(page.locator('#community-empty')).toBeVisible();
  await expect(page.locator('#cf-country-cta')).toBeHidden();
  await expect(page.locator('#community-privacy-banner')).toBeHidden();
});

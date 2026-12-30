import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// The signed-in profile page: a read that fails is said plainly, with a
// "Try again", never "signed out" or an empty section; and no database
// text reaches the page.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const PROFILE = {
  id: ME, username: 'e2e_tester', display_name: 'E2E Name', bio: null, avatar_url: null, region_primary: null,
  created_at: '2026-01-01T00:00:00Z', observation_count: 0, species_count: 0, karma_total: 0,
  gamification_opt_in: false, stats_json: null, is_expert: false,
};

async function backend(page: Page, down: { re: RegExp | null }, profile: object | null = PROFILE) {
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (down.re?.test(path)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    // The own row: get_my_profile(), member_profiles() and the public columns of users.
    if (path === 'rpc/member_profiles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(profile ? [profile] : []) });
    }
    if (path === 'rpc/get_my_profile' || path === 'users') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one || path.startsWith('rpc/') ? profile : (profile ? [profile] : [])) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one ? null : (path.startsWith('rpc/') ? null : [])) });
  });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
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

test('profile: an own profile that could not be read is not "signed out"', async ({ authedPage: page }) => {
  const down = { re: /^rpc\/get_my_profile$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/profile/');
  await expect(page.locator('#signed-out')).toBeHidden();
  await failedThenRetried(page, '#profile-load-error', down);
  await expect(page.locator('#signed-in')).toBeVisible();
});

test('profile: recent observations that could not be read are not "no observations yet"', async ({ authedPage: page }) => {
  const down = { re: /^observations$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/profile/');
  await expect(page.locator('#no-observations')).toBeHidden();
  await failedThenRetried(page, '#profile-recent-load-error', down);
  await expect(page.locator('#no-observations')).toBeVisible();
});

test('profile: a widget whose read failed is not empty', async ({ authedPage: page }) => {
  const down = { re: /^profile_top_species$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/profile/');
  const widget = page.locator('[data-widget="top-species"]');
  await expect(widget.locator('[data-state="empty"]')).toBeHidden();
  await failedThenRetried(page, '#profile-top-species-load-error', down);
  await expect(widget.locator('[data-state="empty"]')).toBeVisible();
});

test('profile: no row yet is not a load error', async ({ authedPage: page }) => {
  await backend(page, { re: null }, null);
  await page.goto('/en/profile/');
  await expect(page.locator('#signed-out')).toBeVisible();
  await expect(page.locator('#profile-load-error')).toBeHidden();
});

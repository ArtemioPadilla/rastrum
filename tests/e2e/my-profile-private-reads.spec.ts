/**
 * The signed-in user's private columns load through get_my_profile():
 * Profile → Edit fills birthday / timezone / licence from the RPC, and
 * Notifications shows the stored toggles. No table read asks users for a
 * private column, even when the RPC fails (authenticated has no table
 * access to those columns; the schema applies that only after checking the
 * RPC works).
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';

const USER_ID = 'e2e-user-00000000-0000-0000-0000-000000000001';
const PRIVATE = new Set([
  'created_at', 'updated_at', 'preferred_lang', 'observer_license', 'streak_digest_opt_in',
  'stats_cached_at', 'stats_json', 'credentialed_at', 'credentialed_by', 'notification_prefs',
  'grace_until', 'vote_count', 'dismissed_privacy_intro_at', 'onboarding_completed_at',
  'centroid_geog', 'country_code_source', 'timezone', 'last_active_at', 'surprises_opt_in',
  'last_observation_defaults', 'email_notifications_enabled', 'last_digest_sent_at', 'birthday',
]);
const PUBLIC_ROW = {
  id: USER_ID, username: 'e2e_tester', display_name: 'E2E Name', bio: 'Bio', avatar_url: null,
  region_primary: 'Oaxaca', country_code: null, joined_at: '2026-01-01T00:00:00Z', is_expert: false,
  expert_taxa: null, credentialed_researcher: false, karma_total: 10, karma_updated_at: null,
  observation_count: 3, species_count: 2, obs_count_7d: 0, obs_count_30d: 1,
  last_observation_at: null, follower_count: 0, following_count: 0, profile_public: true,
  profile_privacy: {}, gamification_opt_in: true, hide_from_leaderboards: false,
};
const PRIVATE_ROW = {
  id: USER_ID, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  preferred_lang: 'en', observer_license: 'CC0', streak_digest_opt_in: false,
  notification_prefs: { email: { weekly_digest: false } }, timezone: 'America/Mexico_City',
  birthday: '1990-01-02', country_code_source: 'user', surprises_opt_in: false,
  last_observation_defaults: {}, onboarding_completed_at: '2026-01-02T00:00:00Z',
  dismissed_privacy_intro_at: '2026-01-02T00:00:00Z',
};

async function mockBackend(page: Page, opts: { rpcLive: boolean }) {
  const tableReads: string[] = [];
  const writes: string[] = [];
  let rpcCalls = 0;
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' }),
  }));
  // The name comes from member_name() (the table read leaves it out).
  await page.route('**/rest/v1/rpc/member_name*', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(PUBLIC_ROW.display_name),
  }));
  // The profile fields (bio, region, counts, …) come from member_profiles().
  await page.route('**/rest/v1/rpc/member_profiles*', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([PUBLIC_ROW]),
  }));
  await page.route('**/rest/v1/rpc/get_my_profile*', (route) => {
    rpcCalls++;
    if (!opts.rpcLive) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'PGRST202', message: 'not found' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PRIVATE_ROW) });
  });
  await page.route('**/rest/v1/users?*', (route) => {
    if (route.request().method() !== 'GET') {
      writes.push(route.request().postData() ?? '');
      return route.fulfill({ status: 204, body: '' });
    }
    const select = new URL(route.request().url()).searchParams.get('select') ?? '';
    tableReads.push(select);
    const cols = select.split(',').map((c) => c.trim());
    const isFallback = cols.some((c) => PRIVATE.has(c));
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(isFallback ? PRIVATE_ROW : PUBLIC_ROW),
    });
  });
  return { tableReads, writes, rpcCount: () => rpcCalls };
}

test('Profile → Edit loads private fields through get_my_profile()', async ({ authedPage: page }) => {
  const m = await mockBackend(page, { rpcLive: true });
  await page.goto('/en/profile/edit/');
  const form = page.locator('#edit-form');
  await expect(form.locator('input[name="display_name"]')).toHaveValue('E2E Name');
  await expect(form.locator('input[name="birthday"]')).toHaveValue('1990-01-02');
  await expect(form.locator('select[name="observer_license"]')).toHaveValue('CC0');
  expect(m.rpcCount()).toBeGreaterThan(0);
  // No table read asked for a private column.
  for (const sel of m.tableReads) {
    expect(sel.split(',').map((c) => c.trim()).filter((c) => PRIVATE.has(c)), sel).toEqual([]);
  }
});

test('if get_my_profile() fails, nothing falls back to reading private columns from the table', async ({ authedPage: page }) => {
  const m = await mockBackend(page, { rpcLive: false });
  await page.goto('/en/profile/edit/');
  await expect.poll(() => m.rpcCount()).toBeGreaterThan(0);
  await expect(page.locator('#edit-form input[name="birthday"]')).toHaveValue('');
  for (const sel of m.tableReads) {
    expect(sel.split(',').map((c) => c.trim()).filter((c) => PRIVATE.has(c)), sel).toEqual([]);
  }
  // The unfilled form cannot be saved over the stored profile.
  await expect(page.locator('#save-btn')).toBeDisabled();
  await expect(page.locator('#form-error')).toBeVisible();
  await page.locator('#edit-form').evaluate((f) => f.dispatchEvent(new Event('submit', { cancelable: true })));
  await page.waitForTimeout(300);
  expect(m.writes).toEqual([]);
});

test('if get_my_profile() fails, Notifications cannot save over the stored toggles', async ({ authedPage: page }) => {
  const m = await mockBackend(page, { rpcLive: false });
  await page.goto('/en/profile/notifications/');
  await expect(page.locator('#rastrum-toast-container')).toContainText("Couldn't load your preferences");
  const toggles = page.locator('button.notif-toggle');
  for (const toggle of await toggles.all()) await expect(toggle).toBeDisabled();
  await page.locator('button.notif-toggle[data-trigger="weekly_digest"]').click({ force: true });
  await page.waitForTimeout(800); // past the 500 ms save debounce
  expect(m.writes).toEqual([]);
});

test('Notifications shows the stored toggles from get_my_profile()', async ({ authedPage: page }) => {
  const m = await mockBackend(page, { rpcLive: true });
  await page.goto('/en/profile/notifications/');
  await expect(page.locator('button.notif-toggle[data-channel="email"][data-trigger="weekly_digest"]')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('button.notif-toggle[data-channel="inbox"][data-trigger="validator_thanks"]')).toHaveAttribute('aria-checked', 'true');
  expect(m.rpcCount()).toBeGreaterThan(0);
});

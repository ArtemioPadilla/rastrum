import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Members: privacy settings are never shown or saved from a read that
// failed; a privacy choice that wasn't saved says so; counts and lists that
// failed are not 0 or "nothing yet".

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

async function mock(page: Page, handle: (path: string, url: URL, method: string) => unknown) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    const out = handle(path, url, route.request().method());
    if (out === 'fail') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = (out ?? []) as unknown[];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/3', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (Array.isArray(body) ? body[0] ?? null : body) : body),
    });
  });
}

test('privacy settings: a failed read shows the load error, not the defaults, and saves nothing', async ({ authedPage: page }) => {
  let down = true;
  const writes: string[] = [];
  await mock(page, (path, url, method) => {
    if (path === 'users' && method === 'PATCH') { writes.push('PATCH'); return []; }
    if (path === 'users' && (url.searchParams.get('select') ?? '') === 'profile_privacy') {
      return down ? 'fail' : [{ profile_privacy: { profile: 'private', observation_map: 'private' } }];
    }
    return [];
  });
  await page.goto('/en/profile/settings/privacy/');
  const block = page.locator('#privacy-matrix-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('[data-privacy-body]')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  expect(writes).toEqual([]);

  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('[data-privacy-body]')).toBeVisible();
  expect(writes).toEqual([]);
});

test('privacy settings: a change that wasn\'t saved goes back and says so', async ({ authedPage: page }) => {
  await mock(page, (path, url, method) => {
    if (path === 'users' && method === 'PATCH') return 'fail';
    if (path === 'users' && (url.searchParams.get('select') ?? '') === 'profile_privacy') {
      return [{ profile_privacy: { observation_map: 'private' } }];
    }
    return [];
  });
  await page.goto('/en/profile/settings/privacy/');
  const priv = page.locator('button[data-facet="observation_map"][data-level="private"]');
  const pub = page.locator('button[data-facet="observation_map"][data-level="public"]');
  await expect(priv).toHaveAttribute('aria-checked', 'true');
  await pub.click();
  await expect(page.locator('[data-toast-error]')).toBeVisible();
  // Back to what is saved.
  await expect(priv).toHaveAttribute('aria-checked', 'true');
  await expect(pub).toHaveAttribute('aria-checked', 'false');
});

test('privacy intro: "use recommended defaults" that wasn\'t saved says so and keeps the banner', async ({ authedPage: page }) => {
  await mock(page, (path, url, method) => {
    if (path === 'rpc/get_my_profile') return [{ id: ME, dismissed_privacy_intro_at: null }];
    if (path === 'users' && method === 'PATCH') return 'fail';
    // getMyProfile reads the public columns as well as the RPC.
    if (path === 'users' && url.searchParams.get('id') === `eq.${ME}`) return [{ id: ME, username: 'e2e' }];
    return [];
  });
  await page.goto('/en/profile/');
  const banner = page.locator('#privacy-intro-banner');
  await expect(banner).toBeVisible();
  await page.locator('#privacy-intro-default').click();
  await expect(page.locator('body')).toContainText("That didn't go through");
  await expect(banner).toBeVisible();
});

test('export: a count that failed is "—", not 0, and the export stays available', async ({ authedPage: page }) => {
  await mock(page, (path) => (path === 'observations' ? 'fail' : []));
  await page.goto('/en/profile/export/');
  await expect(page.locator('#count')).toHaveText('—');
  await expect(page.locator('#download-btn')).toBeEnabled();
});

test('trails: a failed read is not "no trails"; "Try again" re-reads', async ({ authedPage: page }) => {
  let down = true;
  await mock(page, (path) => (down && path === 'trails' ? 'fail' : []));
  await page.goto('/en/explore/trails/');
  const block = page.locator('#nearby-trails-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#my-trails-load-error')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#nearby-trails-list')).not.toBeEmpty();
});

import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Validation and the watchlist: a failed read is not "nothing here", a
// count that failed is not 0, and "my taxa" never filters on taxa that
// didn't load.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

async function mock(page: Page, handle: (path: string, url: URL) => unknown) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    const out = handle(path, url);
    if (out === 'fail') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = (out ?? []) as unknown[];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('watchlist: a failed follows read is not your own activity alone; "Try again" re-reads', async ({ authedPage: page }) => {
  let down = true;
  await mock(page, (path) => (down && path === 'follows' ? 'fail' : []));
  await page.goto('/en/explore/watchlist/');
  const err = page.locator('.watchlist-error');
  await expect(err).toBeVisible();
  await expect(page.locator('.watchlist-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await err.getByRole('button').click();
  await expect(err).toBeHidden();
  await expect(page.locator('.watchlist-empty')).toBeVisible();
});

test('validation queue: a failed read is the load error, not "nothing to validate"; "Try again" re-reads', async ({ authedPage: page }) => {
  let down = true;
  await mock(page, (path) => (down && path === 'validation_queue' ? 'fail' : []));
  await page.goto('/en/explore/validate/');
  const block = page.locator('#vq-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#vq-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
});

test('validation queue: without my taxa the queue still lists, without the "my taxa" chip', async ({ authedPage: page }) => {
  await mock(page, (path, url) => (path === 'users' && (url.searchParams.get('select') ?? '') === 'expert_taxa' ? 'fail' : []));
  await page.goto('/en/explore/validate/');
  await expect(page.locator('#vq-empty')).toBeVisible();
  await expect(page.locator('#vq-error')).toBeHidden();
  await expect(page.locator('#vq-filterbar')).toBeHidden();
});

test('validation dashboard: a failed count is "—" and not "you haven\'t suggested anything yet"', async ({ authedPage: page }) => {
  await mock(page, (path) => (path === 'identifications' ? 'fail' : []));
  await page.goto('/en/profile/validate/');
  await expect(page.locator('#vd-load-error')).toBeVisible();
  await expect(page.locator('#vd-stat-suggestions')).toHaveText('—');
  await expect(page.locator('#vd-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
});

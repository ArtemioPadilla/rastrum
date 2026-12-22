import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Discover: a section whose read failed shows the load error, not its
// "nothing yet" hint, and the other sections still show. A failure is not
// "sign in" for someone who is signed in.

const LEAK = 'permission denied for relation secret_table';

async function mock(page: Page, fail: (table: string, url: URL) => boolean) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const table = url.pathname.replace('/rest/v1/', '');
    if (fail(table, url)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    if (table === 'identifications') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ scientific_name: 'Quercus rugosa', taxa: null }]) });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
}

test('a failed section is not "nothing yet", the others still show, and "Try again" re-reads it', async ({ authedPage: page }) => {
  let down = true;
  await mock(page, (table) => down && table === 'follows');
  await page.goto('/en/discover/');

  const block = page.locator('#discover-followed-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#discover-followed-empty')).toBeHidden();
  await expect(page.locator('#discover-trending-list a')).toHaveCount(1);
  await expect(page.locator('#discover-signin-prompt')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);

  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#discover-followed-empty')).toBeVisible(); // follows nobody
  await expect(page.locator('#discover-trending-list a')).toHaveCount(1); // not doubled
});

test('species lists: a failed read is not "no species"', async ({ authedPage: page }) => {
  await mock(page, (table) => table === 'identifications');
  await page.goto('/es/descubrir/');
  await expect(page.locator('#discover-nearby-load-error')).toBeVisible();
  await expect(page.locator('#discover-trending-load-error')).toBeVisible();
  await expect(page.locator('#discover-nearby-empty')).toBeHidden();
  await expect(page.locator('#discover-trending-empty')).toBeHidden();
});

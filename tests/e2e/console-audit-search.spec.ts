import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// The audit-log search runs in SQL (search_admin_audit): PostgREST refuses
// the casts an or= filter over the before/after JSON would need. The text
// stays out of the address, under 3 characters it is not searched, and a
// failed search says so without the database's message.

const LEAK = 'permission denied for relation secret_table';
const ROW = {
  id: 7, actor_id: 'e2e-user-00000000-0000-0000-0000-000000000001', op: 'user_ban', target_type: 'user',
  target_id: 'found-by-search', before: { note: 'x' }, after: null, reason: 'matched', created_at: '2026-12-21T00:00:00Z',
};

async function mock(page: Page, opts: { searchFails?: { current: boolean } } = {}) {
  const searches: Record<string, unknown>[] = [];
  const ors: string[] = [];
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }]) });
    }
    if (path === 'rpc/search_admin_audit') {
      searches.push(JSON.parse(route.request().postData() ?? '{}'));
      if (opts.searchFails?.current) {
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'PGRST100', message: LEAK }) });
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([ROW]) });
    }
    if (path === 'admin_audit' && url.searchParams.has('or')) ors.push(url.searchParams.get('or') ?? '');
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? null : []),
    });
  });
  return { searches, ors };
}

test('audit log: a search goes to search_admin_audit as text, and stays out of the address', async ({ adminPage: page }) => {
  const { searches, ors } = await mock(page);
  await page.goto('/en/console/audit/');
  await expect(page.locator('#audit-rows')).toContainText('No audit entries');

  await page.locator('#audit-search').fill('x,actor_id.not.is.null');
  await expect(page.locator('#audit-rows')).toContainText('found-by-search');
  expect(searches).toHaveLength(1);
  expect(searches[0]).toMatchObject({ p_query: 'x,actor_id.not.is.null', p_limit: 500 });
  expect(typeof searches[0].p_since).toBe('string'); // the default 7-day window
  expect(ors).toEqual([]);
  expect(page.url()).not.toContain('actor_id');
  expect(new URL(page.url()).searchParams.has('search')).toBe(false);

  // Clearing it shows the unsearched list again.
  await page.locator('[data-remove-filter="search"]').click();
  await expect(page.locator('#audit-rows')).toContainText('No audit entries');
});

test('audit log: under 3 characters says so and does not search', async ({ adminPage: page }) => {
  const { searches } = await mock(page);
  await page.goto('/en/console/audit/');
  await expect(page.locator('#audit-rows')).toBeVisible();
  await page.locator('#audit-search').fill(' ab ');
  await expect(page.locator('#audit-search-hint')).toBeVisible();
  await page.waitForTimeout(500);
  expect(searches).toEqual([]);
  await page.locator('#audit-search').fill('abc');
  await expect(page.locator('#audit-search-hint')).toBeHidden();
  await expect.poll(() => searches.length).toBe(1);
});

test('audit log: a link that still carries a search is cleaned, not applied', async ({ adminPage: page }) => {
  const { searches } = await mock(page);
  await page.goto('/en/console/audit/?op=user_ban&search=' + encodeURIComponent('someone'));
  await expect(page.locator('#audit-rows')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.has('search')).toBe(false);
  expect(new URL(page.url()).searchParams.get('op')).toBe('user_ban');
  await expect(page.locator('#audit-filter-op')).toHaveValue('user_ban');
  expect(searches).toEqual([]);
});

test('audit log: a failed search says so, without the database message; "Try again" searches again', async ({ adminPage: page }) => {
  const searchFails = { current: true };
  const { searches } = await mock(page, { searchFails });
  await page.goto('/en/console/audit/');
  await expect(page.locator('#audit-rows')).toBeVisible();
  await page.locator('#audit-search').fill('needle');
  const block = page.locator('#audit-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#audit-rows')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);

  searchFails.current = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#audit-rows')).toContainText('found-by-search');
  expect(searches).toHaveLength(2);
});

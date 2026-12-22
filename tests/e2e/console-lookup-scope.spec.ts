import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// A name typed that matches nobody narrows a console tool to nothing, never
// to everything; and what is typed into a search stays text.

async function mock(page: Page, rows: Record<string, unknown[]> = {}, seen?: (path: string, url: URL) => void) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    seen?.(path, url);
    if (path === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }]) });
    }
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = rows[path] ?? [];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('forensics: an unknown username exports nothing and says so', async ({ adminPage: page }) => {
  const exports: string[] = [];
  await page.route('**/functions/v1/admin*', (route) => { exports.push(route.request().postData() ?? ''); return route.fulfill({ contentType: 'application/json', body: '{}' }); });
  await mock(page); // the username lookup finds nobody
  await page.goto('/en/console/forensics/');
  await page.locator('#forensics-actor').fill('nobody-by-that-name');
  await page.locator('#forensics-preview').click();
  await expect(page.locator('#forensics-error')).toContainText("There's no user with that username");
  await page.waitForTimeout(300);
  expect(exports).toEqual([]);
});

test('errors: bulk acknowledge with an unknown username is not opened', async ({ adminPage: page }) => {
  await mock(page, {
    function_errors: [{ id: 'e1', function_name: 'identify', code: 'X1', actor_id: null, context: null, error_message: 'boom', acknowledged_at: null, acknowledged_by: null, ack_notes: null, created_at: '2026-12-22T00:00:00Z' }],
  });
  await page.goto('/en/console/errors/');
  const bulk = page.locator('#errors-bulk-ack');
  await expect(bulk).toBeEnabled();
  await page.evaluate(() => {
    (window as unknown as { __opened: number }).__opened = 0;
    document.addEventListener('console:slideover-open', () => { (window as unknown as { __opened: number }).__opened++; });
  });
  await page.locator('#errors-actor').evaluate((el: HTMLInputElement) => { el.value = 'nobody-by-that-name'; });
  await bulk.click();
  await expect(page.locator('#errors-error')).toContainText("There's no user with that username");
  expect(await page.evaluate(() => (window as unknown as { __opened: number }).__opened)).toBe(0);
});

test('audit log: what is typed in the search stays text', async ({ adminPage: page }) => {
  const ors: string[] = [];
  await mock(page, {}, (path, url) => { if (path === 'admin_audit' && url.searchParams.has('or')) ors.push(url.searchParams.get('or') ?? ''); });
  await page.goto('/en/console/audit/?search=' + encodeURIComponent('x,actor_id.not.is.null'));
  await expect.poll(() => ors.length).toBeGreaterThan(0);
  for (const f of ors) {
    expect(f).toBe('(reason.ilike.%x actor_id.not.is.null%,before::text.ilike.%x actor_id.not.is.null%,after::text.ilike.%x actor_id.not.is.null%)');
  }
});

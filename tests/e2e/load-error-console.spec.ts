import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Console: a count or list that failed to load is not 0 or "nothing yet".
// The rest of the page still shows, and "Try again" re-reads.

const LEAK = 'permission denied for relation secret_table';

async function mockConsole(page: Page, failing: { current: Set<string> }) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const table = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (table === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }, { role: 'moderator', revoked_at: null }]) });
    }
    if (failing.current.has(table)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    // Counts come back in Content-Range; lists as an empty array.
    return route.fulfill({ contentType: 'application/json', headers: { 'content-range': '*/5', 'access-control-expose-headers': 'content-range' }, body: '[]' });
  });
}

test('overview: a count that failed is "—", not 0, and "Try again" re-reads it', async ({ adminPage: page }) => {
  const failing = { current: new Set(['observations', 'reports']) };
  await mockConsole(page, failing);
  await page.goto('/en/console/');

  const block = page.locator('#admin-overview-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#admin-kpi-total-users')).toHaveText('5');
  await expect(page.locator('#admin-kpi-total-obs')).toHaveText('—');
  await expect(page.locator('#admin-kpi-rg-pct')).toHaveText('—');
  await expect(page.locator('#admin-kpi-open-reports')).toHaveText('—');
  // Not "nothing on fire" while a count is unknown.
  await expect(page.locator('#admin-overview-alerts')).not.toContainText('Nothing');
  await expect(page.locator('#admin-overview-alerts')).not.toContainText('open report');
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#admin-kpi-total-obs')).toHaveText('5');
  await expect(page.locator('#admin-kpi-open-reports')).toHaveText('5');
});

test('overview: a failed activity read is not "no admin actions yet"', async ({ adminPage: page }) => {
  await mockConsole(page, { current: new Set(['admin_audit']) });
  await page.goto('/en/console/');
  await expect(page.locator('#admin-overview-load-error')).toBeVisible();
  await expect(page.locator('#admin-overview-activity')).not.toContainText('No admin actions');
  await expect(page.locator('#admin-kpi-total-users')).toHaveText('5');
});

test('moderator overview: a failed count is "—" and no "nothing to do"; "Try again" re-reads', async ({ adminPage: page }) => {
  const failing = { current: new Set(['reports']) };
  await mockConsole(page, failing);
  await page.goto('/en/console/?role=moderator');

  const block = page.locator('#mod-overview-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#mod-kpi-open-reports')).toHaveText('—');
  await expect(page.locator('#mod-kpi-active-bans')).toHaveText('5');
  await expect(page.locator('#mod-overview-items')).toBeEmpty();
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#mod-kpi-open-reports')).toHaveText('5');
  // The open reports link to the queue (a real address, not template text).
  await expect(page.locator('#mod-overview-items a')).toHaveAttribute('href', '/en/console/flag-queue/');
});

import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Console overviews: action items speak the page's language and link to
// the console tab they name (a relative "../x/" from /console/ was a 404).

async function mockConsole(page: Page, rows: Record<string, unknown[]> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const table = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (table === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(['admin', 'moderator', 'expert'].map((role) => ({ role, revoked_at: null }))) });
    }
    const body = rows[table] ?? [];
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/5', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('admin overview: alerts link to their console tabs', async ({ adminPage: page }) => {
  await mockConsole(page);
  await page.goto('/en/console/');
  const alerts = page.locator('#admin-overview-alerts a');
  await expect(alerts).toHaveCount(3); // reports, experts, sync (5 each)
  await expect(alerts.nth(0)).toHaveAttribute('href', '/en/console/flag-queue/');
  await expect(alerts.nth(1)).toHaveAttribute('href', '/en/console/experts/');
  await expect(alerts.nth(2)).toHaveAttribute('href', '/en/console/sync/');
});

test('moderator overview (es): the open-reports item links to the Spanish queue', async ({ adminPage: page }) => {
  await mockConsole(page, { admin_audit: [{ created_at: '2026-05-01T00:00:00Z' }] });
  await page.goto('/es/consola/?role=moderator');
  await expect(page.locator('#mod-overview-items a')).toHaveAttribute('href', '/es/consola/cola-banderas/');
  await expect(page.locator('#mod-kpi-response-time')).toHaveText('1 resueltos');
});

test('expert overview (es): action items are in Spanish and link to the Spanish tabs', async ({ adminPage: page }) => {
  await mockConsole(page, {
    users: [{ expert_taxa: [] }],
    validation_queue: [{ observation_id: 'a' }, { observation_id: 'b' }],
  });
  await page.goto('/es/consola/?role=expert');
  const items = page.locator('#exp-overview-items');
  await expect(items).toContainText('2 validaciones pendientes en tus taxones');
  await expect(items).not.toContainText('pending');
  await expect(items).not.toContainText('Total score');
  await expect(items.locator('a').nth(0)).toHaveAttribute('href', '/es/consola/validacion/');
  await expect(items.locator('a').nth(1)).toHaveAttribute('href', '/es/consola/experiencia/');
});

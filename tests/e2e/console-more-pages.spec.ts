import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// The console sidebar lists about ten pages per role; the others keep their
// page and role check, open by URL, and are listed under "More pages" in the
// ? overlay (and its sidebar button) for the same role.

async function mock(page: Page, roles: string[]) {
  await page.addInitScript(() => { try { localStorage.setItem('rastrum.console.onboardingDone', 'true'); } catch { /* none */ } });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const path = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (path === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(roles.map((role) => ({ role, revoked_at: null }))) });
    }
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object') ? 'null' : '[]',
    });
  });
}

test('admin: eleven pages in the sidebar, the rest under More pages', async ({ adminPage: page }) => {
  await mock(page, ['admin']);
  await page.goto('/en/console/');
  const sidebar = page.locator('[data-console-sidebar] ul[data-role="admin"]');
  await expect(sidebar).toBeVisible();
  await expect(sidebar.locator('a')).toHaveCount(11);
  await expect(sidebar.locator('a[href="/en/console/sync/"]')).toHaveCount(0);

  await page.locator('[data-console-sidebar] [data-console-more-open]').click();
  const more = page.locator('#console-kb-help nav');
  await expect(more).toContainText('More pages');
  await expect(more.locator('a[href="/en/console/sync/"]')).toHaveCount(1);
  await expect(more.locator('a[href="/en/console/expert-applications/"]')).toHaveCount(1);
  await expect(more.locator('a[href="/en/console/bioblitz/"]')).toHaveCount(1);
  // Another role's hidden pages are not offered.
  await expect(more.locator('a[href="/en/console/disputes/"]')).toHaveCount(0);
});

test('a page off the sidebar still opens by URL', async ({ adminPage: page }) => {
  await mock(page, ['admin']);
  const res = await page.goto('/en/console/sync/');
  expect(res?.status()).toBe(200);
  await expect(page.locator('[data-console-sidebar] ul[data-role="admin"]')).toBeVisible();
});

test('expert: the ? overlay offers taxon notes, the sidebar does not (es)', async ({ adminPage: page }) => {
  await mock(page, ['expert']);
  await page.goto('/es/consola/?role=expert');
  const sidebar = page.locator('[data-console-sidebar] ul[data-role="expert"]');
  await expect(sidebar).toBeVisible();
  await expect(sidebar.locator('a')).toHaveCount(4);
  await page.locator('main').click();
  await page.keyboard.press('?');
  const more = page.locator('#console-kb-help nav');
  await expect(more).toContainText('Más páginas');
  await expect(more.locator('a[href*="/consola/notas-taxon/"]')).toHaveCount(1);
  await expect(more.locator('a[href*="/consola/sync/"]')).toHaveCount(0);
});

test('opened before the roles are known, More pages fills in once they are; the panel scrolls', async ({ adminPage: page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('rastrum.console.onboardingDone', 'true'); } catch { /* none */ } });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  let releaseRoles: () => void = () => {};
  const rolesHeld = new Promise<void>((r) => { releaseRoles = r; });
  await page.route('**/rest/v1/**', async (route: Route) => {
    const path = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (path === 'user_roles') {
      await rolesHeld;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }]) });
    }
    return route.fulfill({ contentType: 'application/json', headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' }, body: '[]' });
  });
  await page.setViewportSize({ width: 1366, height: 600 });
  await page.goto('/en/console/');
  await page.locator('[data-console-sidebar] [data-console-more-open]').click();
  await expect(page.locator('#console-kb-help')).toBeVisible();
  await expect(page.locator('#console-kb-help nav a')).toHaveCount(0);
  releaseRoles();
  await expect(page.locator('#console-kb-help nav a[href="/en/console/sync/"]')).toHaveCount(1);
  const panel = page.locator('#console-kb-help > div');
  expect(await panel.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
  const box = (await panel.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(600);
});

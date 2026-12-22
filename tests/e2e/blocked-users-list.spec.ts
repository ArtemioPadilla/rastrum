/**
 * Settings → Privacy lists the people the signed-in user has blocked, by
 * @username. The embed must name real users columns: PostgREST answers an
 * unknown one with 400, which the list used to show as "no blocked users".
 * A failed load shows an error with a retry, never the empty state.
 */
import { test, expect } from './fixtures/auth';

const USER_ID = 'e2e-user-00000000-0000-0000-0000-000000000001';
const USERS_COLUMNS = new Set(['username', 'display_name']);

const ROW = { blocked_id: 'b-1', created_at: '2026-12-01T00:00:00Z', users: { username: 'blocked_one', display_name: 'Blocked One' } };

async function signedIn(page: import('@playwright/test').Page) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' }),
  }));
}

for (const { path, retry } of [
  { path: '/en/profile/settings/privacy/', retry: 'Try again' },
  { path: '/es/perfil/ajustes/privacy/', retry: 'Reintentar' },
]) {
  test(`a failed load shows an error and retries (${path})`, async ({ authedPage: page }) => {
    await signedIn(page);
    let calls = 0;
    await page.route('**/rest/v1/blocks*', (route) => {
      calls += 1;
      if (calls === 1) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'boom' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([ROW]) });
    });
    await page.goto(path);
    const failed = page.locator('.rastrum-blocked-error');
    await expect(failed).toBeVisible();
    await expect(page.locator('.rastrum-blocked-empty')).toBeHidden();
    await failed.getByRole('button', { name: retry }).click();
    await expect(page.locator('.rastrum-blocked-list li')).toContainText('@blocked_one');
    await expect(failed).toBeHidden();
  });
}

for (const path of ['/en/profile/settings/privacy/', '/es/perfil/ajustes/privacy/']) {
  test(`blocked users render by username (${path})`, async ({ authedPage: page }) => {
    await signedIn(page);
    await page.route('**/rest/v1/blocks*', (route) => {
      const select = new URL(route.request().url()).searchParams.get('select') ?? '';
      const embed = select.match(/users:blocked_id\(([^)]*)\)/)?.[1] ?? '';
      const unknown = embed.split(',').map((c) => c.trim()).filter((c) => c && !USERS_COLUMNS.has(c));
      if (!embed || unknown.length) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ code: '42703', message: `column users.${unknown[0] ?? '?'} does not exist` }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([ROW]),
      });
    });
    await page.goto(path);
    const list = page.locator('.rastrum-blocked-list');
    await expect(list).toBeVisible();
    await expect(list.locator('li')).toHaveCount(1);
    await expect(list.locator('li')).toContainText('@blocked_one');
    await expect(page.locator('.rastrum-blocked-empty')).toBeHidden();
  });
}

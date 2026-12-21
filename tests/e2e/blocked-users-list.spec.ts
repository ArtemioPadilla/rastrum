/**
 * Settings → Privacy lists the people the signed-in user has blocked, by
 * @username. The embed must name real users columns: PostgREST answers an
 * unknown one with 400, which the list used to show as "no blocked users".
 */
import { test, expect } from './fixtures/auth';

const USER_ID = 'e2e-user-00000000-0000-0000-0000-000000000001';
const USERS_COLUMNS = new Set(['username', 'display_name']);

for (const path of ['/en/profile/settings/privacy/', '/es/perfil/ajustes/privacy/']) {
  test(`blocked users render by username (${path})`, async ({ authedPage: page }) => {
    await page.route('**/auth/v1/user*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' }),
    }));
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
        body: JSON.stringify([
          { blocked_id: 'b-1', created_at: '2026-12-01T00:00:00Z', users: { username: 'blocked_one', display_name: 'Blocked One' } },
        ]),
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

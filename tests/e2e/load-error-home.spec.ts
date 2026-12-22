import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// Home, signed in: recent observations that could not be read are not
// "nothing yet", and "Try again" re-reads them; no database text shows.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

async function backend(page: Page, down: { re: RegExp | null }) {
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (down.re?.test(path)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one ? null : (path.startsWith('rpc/') ? null : [])) });
  });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await dismissConsent(page);
}

test('home: recent observations that could not be read are not "nothing yet"', async ({ authedPage: page }) => {
  const down = { re: /^observations$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/');
  const block = page.locator('#home-recent-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('.hr-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down.re = null;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('.hr-empty')).toBeVisible();
});

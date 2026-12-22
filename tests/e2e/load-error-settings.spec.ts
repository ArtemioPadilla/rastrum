import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// Settings → Security: a sign-in method that could not be linked says so in
// one plain sentence, never the auth server's own message.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

test('linking a sign-in method that fails shows a plain sentence', async ({ authedPage: page }) => {
  await page.route(/\.supabase\.co\/rest\/v1\//, (route) => route.fulfill({ contentType: 'application/json', body: '[]' }));
  await page.route(/\.supabase\.co\/auth\/v1\//, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/identities/authorize')) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 500, msg: LEAK, message: LEAK }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated', identities: [] }) });
  });
  await dismissConsent(page);
  await page.goto('/en/profile/settings/security/');
  await page.locator('#link-google-btn').click();
  const status = page.locator('#identity-status');
  await expect(status).toBeVisible();
  await expect(status).toContainText("That didn't go through");
  await expect(page.locator('body')).not.toContainText(LEAK);
});

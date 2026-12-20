/**
 * The auth fixtures must actually sign the app in. Until 2026-12-20 the
 * fixture wrote the session under `sb-<ref>-auth-token`, a key the client
 * never reads, so ~19 specs that claim a signed-in user ran signed out and
 * still passed (they mostly assert that pages render). This spec proves the
 * client picks the session up: it sends the mock token to Supabase. The
 * fixture answers mock-token requests locally (401), and this spec mocks the
 * rest; nothing reaches the real project.
 */
import { test, expect } from './fixtures/auth';

test('authedPage is signed in: the client sends the mock session token', async ({ authedPage: page }) => {
  let withToken = 0;
  await page.route('**/*.supabase.co/**', (route) => {
    if ((route.request().headers()['authorization'] ?? '').includes('mock-jwt-for-e2e-testing')) withToken++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/en/profile/');
  await expect.poll(() => withToken, { timeout: 10_000 }).toBeGreaterThan(0);
});

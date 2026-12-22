/**
 * Sign-in return path (?next=). The sign-in form carries a validated next
 * through every method, the magic-link / OAuth redirect stays on
 * /auth/callback/ (only its query changes), and the callback validates next
 * again before navigating; anything invalid lands on the language home.
 */
import { test, expect } from './fixtures/auth';

const CHAT = '/en/chat/?attach=observation:00000000-0000-0000-0000-000000000001';
const NEXT = encodeURIComponent(CHAT);

test.describe('auth callback', () => {
  test('a valid next lands back on the chat deep link', async ({ authedPage: page }) => {
    await page.goto(`/auth/callback/?next=${NEXT}`);
    await expect(page).toHaveURL((u) => u.pathname === '/en/chat/'
      && u.searchParams.get('attach') === 'observation:00000000-0000-0000-0000-000000000001');
  });

  for (const bad of ['//evil.example/en/', '/auth/callback/', 'javascript:alert(1)', '/en/console/', 'https://evil.example/']) {
    test(`an invalid next (${bad}) lands on /en/`, async ({ authedPage: page }) => {
      await page.goto(`/auth/callback/?next=${encodeURIComponent(bad)}`);
      await expect(page).toHaveURL((u) => u.pathname === '/en/' && u.origin.startsWith('http://127.0.0.1'));
    });
  }
});

test.describe('sign-in form', () => {
  test('the email code request sends a callback URL carrying next', async ({ page }) => {
    let redirectTo: string | null = null;
    await page.route('**/auth/v1/otp*', (route) => {
      redirectTo = new URL(route.request().url()).searchParams.get('redirect_to');
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto(`/en/sign-in/?next=${NEXT}`);
    await page.locator('#email').fill('someone@example.org');
    await page.locator('#email-form').evaluate((f: HTMLFormElement) => f.requestSubmit());
    await expect.poll(() => redirectTo).not.toBeNull();
    const cb = new URL(redirectTo!);
    expect(cb.pathname).toBe('/auth/callback/');
    expect(cb.searchParams.get('next')).toBe(CHAT);
  });

  test('an invalid next is not passed on', async ({ page }) => {
    let redirectTo: string | null = null;
    await page.route('**/auth/v1/otp*', (route) => {
      redirectTo = new URL(route.request().url()).searchParams.get('redirect_to');
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto(`/en/sign-in/?next=${encodeURIComponent('//evil.example/en/')}`);
    await page.locator('#email').fill('someone@example.org');
    await page.locator('#email-form').evaluate((f: HTMLFormElement) => f.requestSubmit());
    await expect.poll(() => redirectTo).not.toBeNull();
    const cb = new URL(redirectTo!);
    expect(cb.pathname).toBe('/auth/callback/');
    expect(cb.search).toBe('');
  });

  test('OAuth redirects to the callback carrying next', async ({ page }) => {
    let redirectTo: string | null = null;
    await page.route('**/auth/v1/authorize*', (route) => {
      redirectTo = new URL(route.request().url()).searchParams.get('redirect_to');
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>stub</p>' });
    });
    await page.goto(`/en/sign-in/?next=${NEXT}`);
    await page.locator('#google-btn').click();
    await expect.poll(() => redirectTo).not.toBeNull();
    const cb = new URL(redirectTo!);
    expect(cb.pathname).toBe('/auth/callback/');
    expect(cb.searchParams.get('next')).toBe(CHAT);
  });

  test('already signed in: goes straight to next', async ({ authedPage: page }) => {
    await page.route('**/auth/v1/user*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
    }));
    await page.goto(`/en/sign-in/?next=${NEXT}`);
    await expect(page).toHaveURL((u) => u.pathname === '/en/chat/');
  });
});

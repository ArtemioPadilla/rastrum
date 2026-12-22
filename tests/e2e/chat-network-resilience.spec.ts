import { test, expect, devices, type Page } from '@playwright/test';

// #1203: /en/chat/ on Android Chrome reported four concurrent
// "TypeError: network error" unhandled rejections at page load. On a flaky
// network the page must degrade silently: no unhandled rejection and no
// uncaught page error, whether the backend or a lazily imported chunk fails.

test.use({ ...devices['Pixel 5'] });

async function trackRejections(page: Page): Promise<() => Promise<string[]>> {
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.addInitScript(() => {
    const w = window as unknown as { __rejections: string[] };
    w.__rejections = [];
    window.addEventListener('unhandledrejection', (e) => {
      w.__rejections.push(String((e as PromiseRejectionEvent).reason));
    });
  });
  return async () => [
    ...pageErrors,
    ...(await page.evaluate(() => (window as unknown as { __rejections: string[] }).__rejections)),
  ];
}

async function signIn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // The app's client uses storageKey 'rastrum-auth-v1' (src/lib/supabase.ts).
    localStorage.setItem('rastrum-auth-v1', JSON.stringify({
      access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh-for-e2e-testing',
      expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
      user: { id: '11111111-1111-4111-8111-111111111111', aud: 'authenticated', role: 'authenticated' },
    }));
  });
}

test.describe('chat page on a failing network (#1203)', () => {
  test('signed in, backend unreachable: no unhandled rejections', async ({ page }) => {
    const errors = await trackRejections(page);
    await signIn(page);
    await page.route(/supabase\.co/, (route) => route.abort('failed'));
    await page.goto('/en/chat/');
    await expect(page.locator('#chat-history, #chat-consent').first()).toBeAttached();
    await page.waitForTimeout(3000);
    expect(await errors()).toEqual([]);
  });

  test('lazily imported chat chunks fail: no unhandled rejections', async ({ page }) => {
    const errors = await trackRejections(page);
    // onnx-vision is imported fire-and-forget at init (Gemma cache probe).
    await page.route(/\/_astro\/(onnx-vision|chat-bubble-html)[^/]*\.js/, (route) => route.abort('failed'));
    await page.goto('/en/chat/');
    await expect(page.locator('#chat-history, #chat-consent').first()).toBeAttached();
    await page.waitForTimeout(3000);
    expect(await errors()).toEqual([]);
  });
});

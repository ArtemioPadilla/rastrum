import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Expert application: when a check can't be read the page says so, instead
// of offering the form (which could then be sent twice) or "sign in".

const LEAK = 'permission denied for relation secret_table';

async function mock(page: Page, failing: { current: Set<string> }) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const path = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (failing.current.has(path)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    if (path === 'rpc/has_karma_privilege') return route.fulfill({ contentType: 'application/json', body: 'true' });
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
}

test('a failed pending-application check is not the form; "Try again" re-checks', async ({ authedPage: page }) => {
  const failing = { current: new Set(['expert_applications']) };
  await mock(page, failing);
  await page.goto('/en/profile/expert-apply/');

  const block = page.locator('#expert-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#expert-form')).toBeHidden();
  await expect(page.locator('#expert-signin')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#expert-form')).toBeVisible();
});

test('karma numbers that failed to load are not "you need 0"', async ({ authedPage: page }) => {
  await mock(page, { current: new Set(['karma_thresholds']) });
  await page.route('**/rest/v1/rpc/has_karma_privilege*', (route) => route.fulfill({ contentType: 'application/json', body: 'false' }));
  await page.goto('/es/perfil/aplicar-experto/');
  await expect(page.locator('#expert-load-error')).toBeVisible();
  await expect(page.locator('#expert-karma')).toBeHidden();
});

test('two pending applications are "already submitted", not an error', async ({ authedPage: page }) => {
  await mock(page, { current: new Set() });
  await page.route('**/rest/v1/expert_applications*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify([{ id: 'a1', status: 'pending' }, { id: 'a2', status: 'pending' }].slice(0, Number(new URL(route.request().url()).searchParams.get('limit') ?? 2))),
  }));
  await page.goto('/en/profile/expert-apply/');
  await expect(page.locator('#expert-pending')).toBeVisible();
  await expect(page.locator('#expert-load-error')).toBeHidden();
});

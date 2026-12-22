import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// My species lists: a failed read is not "you haven't created any lists",
// and a list size that could not be read is not 0.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const LIST = { id: 'l-1', name_en: 'Birds', name_es: 'Aves', description_en: null, description_es: null, visibility: 'public', slug: 'birds', created_at: '2026-05-01T00:00:00Z' };

async function backend(page: Page, down: { re: RegExp | null }, lists: unknown[] = []) {
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (down.re?.test(path)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    if (path === 'species_lists') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(lists) });
    if (path === 'users') return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ username: 'e2e_tester' }]) });
    return route.fulfill({ contentType: 'application/json', headers: { 'content-range': '0-0/3' }, body: '[]' });
  });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await dismissConsent(page);
}

test('lists: a failed read is not "no lists yet"', async ({ authedPage: page }) => {
  const down = { re: /^species_lists$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/profile/lists/');
  const block = page.locator('#sl-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#sl-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down.re = null;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#sl-empty')).toBeVisible();
});

test('lists: a size that could not be read shows "—", not 0', async ({ authedPage: page }) => {
  await backend(page, { re: /^species_list_items$/ }, [LIST]);
  await page.goto('/en/profile/lists/');
  await expect(page.locator('#sl-grid')).toContainText('Birds');
  await expect(page.locator('#sl-grid')).toContainText('—');
  await expect(page.locator('#sl-grid')).not.toContainText('0 ');
});

test('lists: a retry that fails again still says so, without the loading line', async ({ authedPage: page }) => {
  const down = { re: /^users$/ as RegExp | null };
  await backend(page, down, [LIST]);
  await page.goto('/en/profile/lists/');
  const block = page.locator('#sl-load-error');
  await expect(block).toBeVisible();
  await block.getByRole('button').click();
  await expect(block).toBeVisible();
  await expect(page.locator('#sl-loading')).toBeHidden();
  down.re = null;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#sl-grid')).toContainText('Birds');
});

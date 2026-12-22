import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// The chat context picker and the Pokédex: a read that fails is said
// plainly, never "no matches" or an empty dex; and no database text shows.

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
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one ? null : (path.startsWith('rpc/') ? [] : [])) });
  });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await dismissConsent(page);
}

test('chat picker: a failed search is not "no matches"', async ({ authedPage: page }) => {
  const down = { re: /^rpc\/chat_find_observations$/ as RegExp | null };
  await backend(page, down);
  await page.goto('/en/chat/');
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('rastrum:chat-open-entity-picker')));
  const block = page.locator('#chat-entity-picker-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#chat-entity-picker-list')).not.toContainText('No matches');
  await expect(page.locator('body')).not.toContainText(LEAK);
  down.re = null;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#chat-entity-picker-list')).toContainText('No matches');
});

test('dex: a failed read is not an empty dex', async ({ authedPage: page }) => {
  await backend(page, { re: /^(profile_pokedex|observations)$/ });
  await page.goto('/en/profile/dex/');
  await expect(page.locator('#pokedex-load-error')).toBeVisible();
  await expect(page.locator('#pokedex-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
});

import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// An account made with a magic link has no name from a provider. Nothing
// names it after its email: the header uses the username, and the edit form
// leaves the name empty and invites one. Backend mocked; nothing here
// touches production.

const ID = '44444444-4444-4444-8444-444444444444';
const USERNAME = 'valiente_quetzal_123';
const account = { id: ID, aud: 'authenticated', role: 'authenticated', email: 'maria.lopez@e2e.test', user_metadata: {} };

async function backend(page: Page, opts: { name?: string | null; meta?: Record<string, unknown> } = {}) {
  const writes: string[] = [];
  const user = { ...account, user_metadata: opts.meta ?? {} };
  await page.addInitScript((u) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
    access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: u,
  })), user);
  await dismissConsent(page);
  await page.route(/\/auth\/v1\//, (r) => (r.request().url().includes('/user')
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(user) })
    : r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' })));
  const name = opts.name ?? null;
  const row = { id: ID, username: USERNAME, display_name: name, avatar_url: null, karma_total: 0 };
  await page.route(/\/rest\/v1\//, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (!['GET', 'HEAD'].includes(r.request().method()) && !path.includes('/rpc/')) writes.push(`${r.request().method()} ${path}`);
    if (path.endsWith('/rpc/member_name')) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(name) });
    if (path.endsWith('/rpc/member_profiles')) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([row]) });
    if (path.endsWith('/rpc/member_names')) return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    if (path.endsWith('/rpc/get_my_profile') || path.endsWith('/users')) {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(row) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  return writes;
}

test('the header names a magic-link account by its username, never its email', async ({ page }) => {
  await backend(page);
  await page.goto('/en/');
  const avatar = page.locator('#header-avatar');
  await expect(avatar).toHaveAttribute('alt', USERNAME);
  // No photo: the initials are the username's, not the email's.
  await expect.poll(async () => decodeURIComponent((await avatar.getAttribute('src')) ?? '')).toContain('>VA<');
  // What the header caches for the next page (the session itself holds the email).
  const cached = await page.evaluate(() => Object.keys(localStorage)
    .filter((k) => k !== 'rastrum-auth-v1').map((k) => localStorage.getItem(k)).join(' '));
  expect(cached).toContain(USERNAME);
  expect(decodeURIComponent(cached)).not.toMatch(/maria|>MA</);
});

test('the edit form leaves the name empty and invites one', async ({ page }) => {
  await backend(page);
  await page.goto('/en/profile/settings/profile/');
  const name = page.locator('input[name="display_name"]');
  await expect(page.locator('input[name="username"]')).toHaveValue(USERNAME);
  await expect(name).toHaveValue('');
  await expect(name).toHaveAttribute('placeholder', /name/i);
  await expect(page.locator('body')).not.toContainText('maria');
  await expect(page.locator('#pe-name-origin')).toBeHidden();
});

test('a name taken from the email is pointed out once, and dismissing it writes nothing', async ({ page }) => {
  const writes = await backend(page, { name: 'maria.lopez' });
  await page.goto('/en/profile/settings/profile/');
  await expect(page.locator('input[name="display_name"]')).toHaveValue('maria.lopez');
  const note = page.locator('#pe-name-origin');
  await expect(note).toBeVisible();
  await expect(note).toContainText(/email/i);
  await page.locator('#pe-name-origin-dismiss').click();
  await expect(note).toBeHidden();
  const state = await page.evaluate(() => localStorage.getItem('rastrum.user.onboardingState') ?? '');
  expect(state).toContain('name-from-email');
  await page.reload();
  await expect(page.locator('input[name="display_name"]')).toHaveValue('maria.lopez');
  await expect(note).toBeHidden();
  expect(writes).toEqual([]);
});

test('a name the provider sent is not pointed out, even if it matches the email', async ({ page }) => {
  await backend(page, { name: 'maria.lopez', meta: { full_name: 'maria.lopez' } });
  await page.goto('/en/profile/settings/profile/');
  await expect(page.locator('input[name="display_name"]')).toHaveValue('maria.lopez');
  await expect(page.locator('#pe-name-origin')).toBeHidden();
});

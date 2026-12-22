import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// The inbox, public profiles and follower lists: a failed read is said
// plainly, with a "Try again" that re-reads, never "nothing here", "not
// found" or "private"; and no database text reaches the page.

const LEAK = 'permission denied for relation secret_table';
const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const ANA = { id: '11111111-1111-4111-8111-111111111111', username: 'ana', display_name: null, bio: null, avatar_url: null,
  region_primary: null, joined_at: '2026-01-01T00:00:00Z', karma_total: 0, credentialed_researcher: false,
  follower_count: 0, following_count: 0 };

/** Supabase answers 500 for the paths in `down` (until removed), [] or {} otherwise. */
async function backend(page: Page, down: Set<string>, rows: Record<string, unknown> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (down.has(path)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = path in rows ? rows[path] : (path.startsWith('rpc/') ? null : []);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one && Array.isArray(body) ? (body[0] ?? null) : body) });
  });
}

async function seeFailureThenRetry(page: Page, block: string, down: Set<string>, after?: () => Promise<void>) {
  const el = page.locator(block);
  await expect(el).toBeVisible();
  await expect(el).toHaveAttribute('role', 'alert');
  await expect(page.locator('body')).not.toContainText(LEAK);
  down.clear();
  await el.getByRole('button').click();
  await expect(el).toBeHidden();
  if (after) await after();
}

test('inbox: notifications that could not be read are not "all caught up"', async ({ authedPage: page }) => {
  const down = new Set(['notifications']);
  await backend(page, down);
  await dismissConsent(page);
  await page.goto('/en/inbox/');
  await expect(page.locator('#inbox-empty')).toBeHidden();
  await seeFailureThenRetry(page, '#inbox-load-error', down, async () => {
    await expect(page.locator('#inbox-empty')).toBeVisible();
  });
});

test('inbox: follow requests that could not be read say so', async ({ authedPage: page }) => {
  const down = new Set(['follows']);
  await backend(page, down);
  await dismissConsent(page);
  await page.goto('/en/inbox/');
  await seeFailureThenRetry(page, '#inbox-requests-load-error', down, async () => {
    await expect(page.locator('#inbox-requests')).toBeHidden();
  });
});

test('inbox: without the block list, no follow request is shown', async ({ authedPage: page }) => {
  const down = new Set(['blocks']);
  await backend(page, down, { follows: [{ follower_id: ANA.id, tier: 'follower', requested_at: '2026-05-01T00:00:00Z' }], users: [ANA] });
  await dismissConsent(page);
  await page.goto('/en/inbox/');
  await expect(page.locator('#inbox-requests-load-error')).toBeVisible();
  await expect(page.locator('#inbox-requests-list li')).toHaveCount(0);
  down.clear();
  await page.locator('#inbox-requests-load-error').getByRole('button').click();
  await expect(page.locator('#inbox-requests-list li')).toHaveCount(1);
});

test('public profile: a failed read is not "not found"', async ({ page }) => {
  const down = new Set(['users']);
  await backend(page, down, { 'rpc/can_see_facets': { profile: true } });
  await dismissConsent(page);
  await page.goto('/en/profile/u/?username=ana');
  await expect(page.locator('[data-pp-not-found]')).toBeHidden();
  await seeFailureThenRetry(page, '#pp-load-error', down, async () => {
    await expect(page.locator('[data-pp-not-found]')).toBeVisible();
  });
});

test('public profile: visibility that could not be read shows nothing of the profile', async ({ page }) => {
  const down = new Set(['rpc/can_see_facets']);
  await backend(page, down, { users: [ANA] });
  await dismissConsent(page);
  await page.goto('/en/profile/u/?username=ana');
  await expect(page.locator('#pp-load-error')).toBeVisible();
  await expect(page.locator('[data-pp-profile]')).toBeHidden();
  await expect(page.locator('[data-pp-private]')).toBeHidden();
});

test('public profile: stats that could not be read show "—", not 0', async ({ page }) => {
  await backend(page, new Set(['profile_stats_counts']), { users: [ANA], 'rpc/can_see_facets': { profile: true, stats_counts: true } });
  await dismissConsent(page);
  await page.goto('/en/profile/u/?username=ana');
  await expect(page.locator('[data-pp-stat-obs]')).toHaveText('—');
  await expect(page.locator('#pp-load-error')).toBeVisible();
});

for (const [name, path] of [['followers', '/en/profile/u/followers/?username=ana'], ['following', '/en/profile/u/following/?username=ana']]) {
  test(`${name} list: a failed read is not "nobody yet"`, async ({ page }) => {
    const down = new Set(['follows']);
    await backend(page, down, { users: [ANA] });
    await dismissConsent(page);
    await page.goto(path);
    await expect(page.locator('[data-fv-empty]')).toBeHidden();
    await seeFailureThenRetry(page, '#fv-load-error', down, async () => {
      await expect(page.locator('[data-fv-empty]')).toBeVisible();
    });
  });
}

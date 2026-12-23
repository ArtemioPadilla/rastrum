import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Streak card: a failed read is the load error, not "turn on streaks" or
// "0 days"; and turning streaks on changes nothing but that.
// On the profile page the card sits in a hidden wrapper (its data is used
// elsewhere), so these check its state, not what is on screen.

const LEAK = 'permission denied for relation secret_table';
const fail = (route: Route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });

async function mock(page: Page, handle: (url: URL, method: string) => unknown) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const out = handle(url, route.request().method());
    if (out === 'fail') return fail(route);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(out ?? []) });
  });
}
const card = (page: Page) => page.locator('.rastrum-streak-card');
const shown = /^(?!.*\bhidden\b)/;

test('a failed opt-in read is not "turn on streaks"; "Try again" re-reads', async ({ authedPage: page }) => {
  let down = true;
  await mock(page, (url) => {
    const sel = url.searchParams.get('select') ?? '';
    if (url.pathname === '/rest/v1/users' && sel === 'gamification_opt_in') return down ? 'fail' : [{ gamification_opt_in: true }];
    if (url.pathname === '/rest/v1/user_streaks') return [{ current_days: 4, longest_days: 9, last_qualifying_day: '2026-12-21', updated_at: '2026-12-21T00:00:00Z' }];
    return [];
  });
  await page.goto('/en/profile/');
  const block = card(page).locator('#streak-load-error');
  await expect(block).toHaveClass(shown);
  await expect(card(page).locator('.streak-enable')).toHaveClass(/\bhidden\b/);
  await expect(card(page)).not.toContainText(LEAK);

  down = false;
  await block.locator('[data-load-error-retry]').evaluate((el: HTMLElement) => el.click());
  await expect(block).toHaveClass(/\bhidden\b/);
  await expect(card(page).locator('.streak-longest')).toContainText('9');
});

test('a failed streak read is not "0 days"', async ({ authedPage: page }) => {
  await mock(page, (url) => {
    const sel = url.searchParams.get('select') ?? '';
    if (url.pathname === '/rest/v1/users' && sel === 'gamification_opt_in') return [{ gamification_opt_in: true }];
    if (url.pathname === '/rest/v1/user_streaks') return 'fail';
    return [];
  });
  await page.goto('/en/profile/');
  await expect(card(page).locator('#streak-load-error')).toHaveClass(shown);
  await expect(card(page).locator('.streak-display')).toHaveClass(/\bhidden\b/);
});

test('turning streaks on writes only that, for a person whose profile is private', async ({ authedPage: page }) => {
  const writes: unknown[] = [];
  const reads: string[] = [];
  await mock(page, (url, method) => {
    const sel = url.searchParams.get('select') ?? '';
    if (url.pathname === '/rest/v1/users' && method === 'PATCH') { writes.push('PATCH'); return []; }
    if (url.pathname === '/rest/v1/users') reads.push(sel);
    if (url.pathname === '/rest/v1/users' && sel === 'gamification_opt_in') return [{ gamification_opt_in: false }];
    if (url.pathname === '/rest/v1/users' && sel.includes('profile_privacy')) {
      return [{ profile_public: false, profile_privacy: { profile: 'private', observation_map: 'private' } }];
    }
    return [];
  });
  const patch = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === '/rest/v1/users');
  await page.goto('/en/profile/');
  await expect(card(page).locator('.streak-enable')).toHaveClass(shown);
  await card(page).locator('.streak-enable-btn').evaluate((el: HTMLElement) => el.click());
  expect((await patch).postDataJSON()).toEqual({ gamification_opt_in: true });
  await expect(card(page).locator('.streak-enable')).toHaveClass(/\bhidden\b/);
  expect(writes).toHaveLength(1);
  // The card never reads the privacy settings it has no business changing
  // (the page's own profile read is a different, wider select).
  expect(reads).not.toContain('profile_privacy');
});

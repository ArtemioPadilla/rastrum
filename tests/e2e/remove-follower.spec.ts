import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// On one's own followers page each follower has a Remove button; another
// member's followers page has none.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const ANA = { id: '11111111-1111-4111-8111-111111111111', username: 'ana', avatar_url: null };

async function backend(page: Page, owner: { id: string; username: string }, followCalls: unknown[]) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (path === 'follow') {
      followCalls.push(req.postDataJSON());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    const rows: Record<string, unknown> = {
      users: [owner],
      follows: [{ tier: 'follower', accepted_at: '2026-12-01T00:00:00Z', users: ANA }],
    };
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = path in rows ? rows[path] : (path.startsWith('rpc/') ? [] : []);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one && Array.isArray(body) ? (body[0] ?? null) : body) });
  });
}

test('own followers page: a follower can be removed', async ({ authedPage: page }) => {
  const followCalls: unknown[] = [];
  await backend(page, { id: ME, username: 'me_e2e' }, followCalls);
  await dismissConsent(page);
  await page.goto('/en/profile/u/followers/?username=me_e2e');
  const row = page.locator('[data-fv-list] li').filter({ hasText: '@ana' });
  await expect(row).toBeVisible();
  const btn = row.locator('[data-fv-remove]');
  await expect(btn).toHaveAttribute('aria-label', 'Remove @ana');
  await btn.click();
  const dialog = page.locator('#rastrum-confirm-dialog');
  await expect(dialog).toContainText('Remove @ana from your followers?');
  await dialog.locator('[data-cd-confirm]').click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText('They no longer follow you.')).toBeVisible();
  expect(followCalls).toEqual([{ action: 'remove', follower_id: ANA.id }]);
});

test("another member's followers page has no Remove button", async ({ authedPage: page }) => {
  await backend(page, { id: '22222222-2222-4222-8222-222222222222', username: 'someone' }, []);
  await dismissConsent(page);
  await page.goto('/en/profile/u/followers/?username=someone');
  await expect(page.locator('[data-fv-list] li').filter({ hasText: '@ana' })).toBeVisible();
  await expect(page.locator('[data-fv-remove]')).toHaveCount(0);
});

test('the Remove button is a 44px touch target on a phone', async ({ authedPage: page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await backend(page, { id: ME, username: 'me_e2e' }, []);
  await dismissConsent(page);
  await page.goto('/en/profile/u/followers/?username=me_e2e');
  const box = await page.locator('[data-fv-remove]').boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});

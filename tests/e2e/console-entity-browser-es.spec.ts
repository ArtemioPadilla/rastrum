import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// The shared console browser speaks the page's language: the pagination
// line, the filter placeholders and the row toggle.

const ROWS = [
  { follower_id: 'a0000000-0000-0000-0000-000000000001', followee_id: 'a0000000-0000-0000-0000-000000000002', created_at: '2026-12-20T00:00:00Z', status: 'accepted', tier: 'follower', requested_at: null, accepted_at: null },
  { follower_id: 'a0000000-0000-0000-0000-000000000003', followee_id: 'a0000000-0000-0000-0000-000000000002', created_at: '2026-12-19T00:00:00Z', status: 'pending', tier: 'follower', requested_at: null, accepted_at: null },
];

async function mock(page: Page) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }]) });
    }
    const body = path === 'follows' ? ROWS : [];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': body.length ? `0-${body.length - 1}/${body.length}` : '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(body),
    });
  });
}

test('follows browser (es): pagination, placeholders and the row toggle are in Spanish', async ({ adminPage: page }) => {
  await mock(page);
  await page.goto('/es/consola/seguimientos/');
  await expect(page.locator('#fol-pagination-summary')).toHaveText('1–2 de 2 (página 1 de 1)');
  await expect(page.locator('#fol-f-follower')).toHaveAttribute('placeholder', 'ID o @usuario');
  const toggle = page.locator('[data-toggle-row]').first();
  await expect(toggle).toHaveAttribute('aria-label', 'Expandir fila');
  await expect(page.locator('#fol-rows')).not.toContainText(/\bof\b|Page/);
  // The error line is outside the shell, so a setup that fails before the
  // shell shows still says so.
  expect(await page.locator('#fol-shell #fol-error').count()).toBe(0);
  await expect(page.locator('#fol-error')).toHaveCount(1);
});

test('follows browser (en): the same line in English', async ({ adminPage: page }) => {
  await mock(page);
  await page.goto('/en/console/follows/');
  await expect(page.locator('#fol-pagination-summary')).toHaveText('1–2 of 2 (page 1 of 1)');
  await expect(page.locator('#fol-f-follower')).toHaveAttribute('placeholder', 'ID or @username');
});

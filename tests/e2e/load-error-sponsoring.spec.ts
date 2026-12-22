import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Sponsoring analytics: a failed usage read is "—" and the load error, not
// a flat line, "0 total" or "+0"; "Try again" re-reads. Numbers are in the
// page's language.

const LEAK = 'permission denied for relation secret_table';

async function mock(page: Page, failing: { current: Set<string> }, rows: Record<string, unknown[]> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const table = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (failing.current.has(table)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows[table] ?? []) });
  });
}

test('analytics: a failed usage read is "—" with "Try again", never "0 total"', async ({ authedPage: page }) => {
  const failing = { current: new Set(['ai_usage', 'karma_events']) };
  await mock(page, failing, { karma_events: [{ delta: 3 }] });
  await page.goto('/en/profile/sponsoring/');

  const block = page.locator('#analytics-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#sparkline-total')).toHaveText('—');
  await expect(page.locator('#karma-this-month')).toHaveText('—');
  await expect(page.locator('#estimated-cost')).toHaveText('—');
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#sparkline-total')).toHaveText('0 total');
  await expect(page.locator('#karma-this-month')).toHaveText('+3');
});

test('analytics (es): the total is in Spanish', async ({ authedPage: page }) => {
  await mock(page, { current: new Set() }, { ai_usage: [{ occurred_at: new Date().toISOString(), beneficiary_id: 'b1', tokens_in: null, tokens_out: null }] });
  await page.goto('/es/perfil/patrocinios/');
  await expect(page.locator('#sparkline-total')).toHaveText('1 en total');
  await expect(page.locator('#top-bens')).toContainText('1 llamada');
});

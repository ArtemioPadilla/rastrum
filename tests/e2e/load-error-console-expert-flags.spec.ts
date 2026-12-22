import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Console, expert overview and flag queue: a count or read that failed is
// not 0, "nothing yet" or "target unavailable"; "Try again" re-reads.

const LEAK = 'permission denied for relation secret_table';
const REPORT = {
  id: '00000000-0000-4000-8000-0000000000r1', reporter_id: null, target_type: 'user',
  target_id: '00000000-0000-4000-8000-0000000000u1', reason: 'spam', note: null,
  status: 'open', created_at: '2026-05-01T00:00:00Z', users: null,
};

async function mockConsole(page: Page, failing: { current: Set<string> }, rows: Record<string, unknown[]> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const table = new URL(route.request().url()).pathname.replace('/rest/v1/', '');
    if (table === 'user_roles') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(['admin', 'moderator', 'expert'].map((role) => ({ role, revoked_at: null }))) });
    }
    if (failing.current.has(table)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    const accept = route.request().headers()['accept'] ?? '';
    const body = rows[table] ?? [];
    // .single() / .maybeSingle() ask for one object.
    const one = accept.includes('vnd.pgrst.object');
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/5', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('expert overview: a failed read is "—" and not "no recent contributions"; "Try again" re-reads', async ({ adminPage: page }) => {
  const failing = { current: new Set(['user_expertise', 'identifications']) };
  await mockConsole(page, failing, { users: [{ expert_taxa: [] }] });
  await page.goto('/en/console/?role=expert');

  const block = page.locator('#exp-overview-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#exp-kpi-total-score')).toHaveText('—');
  await expect(page.locator('#exp-kpi-verified-taxa')).toHaveText('—');
  await expect(page.locator('#exp-overview-recent')).not.toContainText('No recent');
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#exp-kpi-verified-taxa')).toHaveText('5');
  await expect(page.locator('#exp-overview-recent')).toContainText('No recent');
});

test('flag queue: a failed list is not "no reports"; "Try again" re-reads', async ({ adminPage: page }) => {
  const failing = { current: new Set(['reports']) };
  await mockConsole(page, failing, { reports: [REPORT] });
  await page.goto('/en/console/flag-queue/');

  const block = page.locator('#flagq-list-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#flagq-list-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator(`li[data-report-id="${REPORT.id}"]`)).toBeVisible();
});

test('flag queue: a failed preview read is not "target unavailable"', async ({ adminPage: page }) => {
  const failing = { current: new Set(['users']) };
  await mockConsole(page, failing, { reports: [REPORT] });
  await page.goto('/en/console/flag-queue/');
  await page.locator(`li[data-report-id="${REPORT.id}"]`).click();

  const block = page.locator('#flagq-preview-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#flagq-preview-unavailable')).toBeHidden();

  failing.current = new Set();
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#flagq-preview-unavailable')).toBeVisible(); // the mock has no such user
});

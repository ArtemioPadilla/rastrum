import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// More console tools: a failed lookup never widens what a tool acts on, a
// failed roles read is not "no roles" or "not authorized", and failures
// are said in plain words.

const LEAK = 'permission denied for relation secret_table';

async function mock(page: Page, fail: (path: string, url: URL) => boolean, rows: Record<string, unknown[]> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    if (fail(path, url)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    // The page's own role check (select=role[,revoked_at]); a list of
    // other users' roles selects more columns and gets the rows below.
    if (path === 'user_roles' && /^role(,revoked_at)?$/.test((url.searchParams.get('select') ?? '').replace(/\s/g, ''))) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(['admin', 'moderator'].map((role) => ({ role, revoked_at: null }))) });
    }
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = rows[path] ?? [];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('forensics: a failed actor lookup never runs the export for every actor', async ({ adminPage: page }) => {
  const exports: string[] = [];
  await page.route('**/functions/v1/admin*', (route) => { exports.push(route.request().postData() ?? ''); return route.fulfill({ contentType: 'application/json', body: '{}' }); });
  await mock(page, (path, url) => path === 'users' && url.searchParams.has('username'));
  await page.goto('/en/console/forensics/');
  await page.locator('#forensics-actor').fill('someone');
  await page.locator('#forensics-preview').click();
  await expect(page.locator('#forensics-error')).toContainText("We couldn't load this");
  await expect(page.locator('body')).not.toContainText(LEAK);
  await page.waitForTimeout(300);
  expect(exports).toEqual([]);
});

test('users: a failed roles read is the load error, not users without roles; "Try again" re-reads', async ({ adminPage: page }) => {
  let down = true;
  await mock(page, (path, url) => down && path === 'user_roles' && (url.searchParams.get('user_id') ?? '').startsWith('in.'), {
    users: [{ id: 'u1', username: 'ana', display_name: 'Ana', avatar_url: null }],
  });
  await page.goto('/en/console/users/');
  const block = page.locator('#users-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#users-list')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#users-list')).toContainText('ana');
});

test('appeals: a failed read is not "not authorized" or "no appeals"; "Try again" re-reads', async ({ adminPage: page }) => {
  let down = true;
  await mock(page, (path) => down && path === 'ban_appeals');
  await page.goto('/en/console/appeals/');
  const block = page.locator('#appeals-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#appeals-not-auth')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
});

test('observations: a failed owner search is not "no observations", and the error clears on the next load', async ({ adminPage: page }) => {
  let down = true;
  await mock(page, (path) => down && path === 'rpc/find_members');
  await page.goto('/en/console/observations/?q=someone');
  await expect(page.locator('#obs-error')).toContainText("We couldn't load this");
  await expect(page.locator('#obs-list-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await page.locator('#obs-filter-owner').fill('someone else');
  await expect(page.locator('#obs-error')).toBeHidden();
  await expect(page.locator('#obs-list-empty')).toBeVisible();
});

test('observations: what is typed in the owner search stays text (no extra filter)', async ({ adminPage: page }) => {
  // It goes to find_members() as an argument, never into a filter on users.
  const queries: unknown[] = [];
  const ors: string[] = [];
  await mock(page, (path, url) => { if (path === 'users' && url.searchParams.has('or')) ors.push(url.searchParams.get('or') ?? ''); return false; });
  await page.route('**/rest/v1/rpc/find_members*', (route) => {
    queries.push(route.request().postDataJSON()?.p_query);
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
  await page.goto('/en/console/observations/?q=' + encodeURIComponent('a,id.not.is.null'));
  await expect(page.locator('#obs-list-empty')).toBeVisible();
  expect(queries).toEqual(['a,id.not.is.null']);
  expect(ors).toEqual([]);
});

test('watchlists: a failed user lookup is the load error, not "no rows"', async ({ adminPage: page }) => {
  await mock(page, (path, url) => path === 'users' && url.searchParams.has('username'));
  await page.goto('/en/console/watchlists/?user=someone');
  await expect(page.locator('#wl-error')).toContainText("We couldn't load this");
  await expect(page.locator('#wl-empty')).toBeHidden();
});

test('users: after a role change, a failed re-read says the roles shown are stale', async ({ adminPage: page }) => {
  await page.route('**/functions/v1/admin*', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  await mock(page, (path, url) => path === 'user_roles' && url.searchParams.get('user_id') === 'eq.u1', {
    users: [{ id: 'u1', username: 'ana', display_name: 'Ana', avatar_url: null }],
    user_roles: [{ user_id: 'u1', role: 'moderator', granted_at: '2026-01-01T00:00:00Z', expires_at: null, revoked_at: null }],
  });
  await page.goto('/en/console/users/');
  await page.locator('li[data-user-id="u1"]').click();
  const block = page.locator('#users-load-error');
  await expect(block).toBeHidden();
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('console:slideover-submit', {
    detail: { id: 'console-slideover-users', action: 'role.revoke', payload: { user_id: 'u1', role: 'moderator' }, reason: 'test' },
  })));
  await expect(block).toBeVisible();
});

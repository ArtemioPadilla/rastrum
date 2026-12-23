import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Console tools: a lookup that failed is not "no such user" (which dropped
// the filter or emptied the list), and failed reads say so in plain words.

const LEAK = 'permission denied for relation secret_table';

async function mock(page: Page, fail: (path: string, url: URL) => boolean, rows: Record<string, unknown[]> = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'user_roles' && url.searchParams.get('role') !== 'eq.researcher') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(['admin', 'expert'].map((role) => ({ role, revoked_at: null }))) });
    }
    if (fail(path, url)) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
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

test('errors: a failed actor lookup is not "every error"; failures are said plainly', async ({ adminPage: page }) => {
  await mock(page, (path, url) => path === 'users' && url.searchParams.has('username'));
  await page.goto('/en/console/errors/?actor=someone');
  const err = page.locator('#errors-error');
  await expect(err).toBeVisible();
  await expect(err).toContainText("We couldn't load this");
  await expect(page.locator('body')).not.toContainText(LEAK);
  await expect(page.locator('#errors-not-auth')).toBeHidden();
});

test('errors: bulk acknowledge is never opened without the actor it is scoped to', async ({ adminPage: page }) => {
  await mock(page, (path, url) => path === 'users' && url.searchParams.has('username'), {
    function_errors: [{ id: 'e1', function_name: 'identify', code: 'X1', actor_id: null, context: null, error_message: 'boom', acknowledged_at: null, acknowledged_by: null, ack_notes: null, created_at: '2026-12-22T00:00:00Z' }],
  });
  await page.goto('/en/console/errors/');
  const bulk = page.locator('#errors-bulk-ack');
  await expect(bulk).toBeEnabled(); // one unacknowledged row loaded
  await page.evaluate(() => {
    (window as unknown as { __opened: number }).__opened = 0;
    document.addEventListener('console:slideover-open', () => { (window as unknown as { __opened: number }).__opened++; });
  });
  // An actor is typed; its lookup fails.
  await page.locator('#errors-actor').evaluate((el: HTMLInputElement) => { el.value = 'someone'; });
  await bulk.click();
  await expect(page.locator('#errors-error')).toContainText("That didn't go through");
  expect(await page.evaluate(() => (window as unknown as { __opened: number }).__opened)).toBe(0);
});

test('errors: a failed refresh takes the previous rows away (they no longer match the filters)', async ({ adminPage: page }) => {
  await mock(page, (path, url) => path === 'users' && url.searchParams.has('username'), {
    function_errors: [{ id: 'e1', function_name: 'identify', code: 'X1', actor_id: null, context: null, error_message: 'boom', acknowledged_at: null, acknowledged_by: null, ack_notes: null, created_at: '2026-12-22T00:00:00Z' }],
  });
  await page.goto('/en/console/errors/');
  await expect(page.locator('#errors-rows')).toBeVisible();
  await page.locator('#errors-actor').fill('someone');
  await page.locator('#errors-actor').dispatchEvent('change');
  await expect(page.locator('#errors-error')).toContainText("We couldn't load this");
  await expect(page.locator('#errors-rows')).toBeHidden();
  await expect(page.locator('#errors-bulk-ack')).toBeDisabled();
});

test('identifications: a failed identifier lookup is the load error, not "no rows"; "Try again" re-reads', async ({ adminPage: page }) => {
  let down = true;
  await mock(page, (path, url) => down && path === 'users' && url.searchParams.has('username'));
  await page.goto('/en/console/identifications/?identifier=someone');
  const err = page.locator('#ids-error');
  await expect(err).toContainText("We couldn't load this");
  await expect(page.locator('#ids-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await err.getByRole('button', { name: 'Try again' }).click();
  await expect(err).toBeHidden();
  await expect(page.locator('#ids-empty')).toBeVisible(); // no such user: no rows
});

test('expert validation: a failed read of the expert\'s taxa is the load error; "Try again" re-reads', async ({ adminPage: page }) => {
  let down = true;
  // The expert's own taxa come from member_profiles().
  await mock(page, (path) => down && path === 'rpc/member_profiles', {
    'rpc/member_profiles': [{ id: 'e2e-user-00000000-0000-0000-0000-000000000001', expert_taxa: [] }],
  });
  await page.goto('/en/console/validation/');
  const block = page.locator('#exp-val-error');
  await expect(block).toBeVisible();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
});

test('credentials: a failed roles read is not "nobody is a researcher"; "Try again" re-reads', async ({ adminPage: page }) => {
  let down = true;
  await mock(page, (path, url) => down && path === 'user_roles' && url.searchParams.get('role') === 'eq.researcher', {
    users: [{ id: 'u1', username: 'ana', display_name: 'Ana', avatar_url: null }],
  });
  await page.goto('/en/console/credentials/');
  const block = page.locator('#creds-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#creds-list')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#creds-list')).toContainText('ana');
});

// People search goes through find_members() (names follow each person's
// setting; staff see them all). Too short a text does not filter and does not
// claim "no users": it says how much to type.
for (const { path, input, list, hint, error } of [
  { path: '/en/console/users/', input: '#users-search', list: '#users-list', hint: '#users-search-hint', error: '#users-load-error' },
  { path: '/en/console/credentials/', input: '#creds-search', list: '#creds-list', hint: '#creds-search-hint', error: '#creds-error' },
]) {
  test(`search ${path}: under 3 letters it asks for more and keeps the list`, async ({ adminPage: page }) => {
    const searched: string[] = [];
    await mock(page, (p) => { if (p === 'rpc/find_members') searched.push(p); return false; }, {
      users: [{ id: 'u1', username: 'ana', avatar_url: null }],
    });
    await page.goto(path);
    await expect(page.locator(list)).toContainText('ana');
    await page.locator(input).fill('an');
    await expect(page.locator(hint)).toHaveText('Type at least 3 letters to search.');
    await expect(page.locator(list)).toContainText('ana');
    expect(searched).toEqual([]);
  });

  test(`search ${path}: a failed search is the load error, not database text`, async ({ adminPage: page }) => {
    await mock(page, (p) => p === 'rpc/find_members', { users: [{ id: 'u1', username: 'ana', avatar_url: null }] });
    await page.goto(path);
    await expect(page.locator(list)).toContainText('ana');
    await page.locator(input).fill('ana');
    await expect(page.locator(error)).toBeVisible();
    await expect(page.locator(error).getByRole('button')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(LEAK);
  });
}

test('observations: an owner text under 3 letters does not filter and asks for more', async ({ adminPage: page }) => {
  const searched: string[] = [];
  await mock(page, (p) => { if (p === 'rpc/find_members') searched.push(p); return false; }, {
    observations: [{ id: 'o1', observer_id: 'u1', observed_at: '2026-12-01T00:00:00Z', primary_taxon_id: null, obscure_level: 'none',
      location_obscured: null, hidden: false, hidden_reason: null, hidden_at: null, hidden_by: null, sync_status: 'synced',
      created_at: '2026-12-01T00:00:00Z', license: null, taxa: { scientific_name: 'Canis latrans' }, users: { username: 'ana', observer_license: null } }],
  });
  await page.goto('/en/console/observations/');
  await expect(page.locator('#obs-list')).toContainText('Canis latrans');
  await page.locator('#obs-filter-owner').fill('an');
  await expect(page.locator('#obs-search-hint')).toHaveText('Type at least 3 letters to search.');
  await expect(page.locator('#obs-list')).toContainText('Canis latrans');
  expect(searched).toEqual([]);
});

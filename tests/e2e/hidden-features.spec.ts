import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// Bioblitz, sponsor pools and sponsoring another person are taken out of the
// product (src/lib/hidden-features.ts): no entry points, no new donations;
// their pages still open by link, noindex; what exists stays manageable.

const REQUESTER = 'a0000000-0000-0000-0000-0000000000c1';

async function mockSponsoring(page: Page) {
  await page.route('**/functions/v1/sponsorships/**', (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith('/requests')
      ? [{ id: 'req-1', requester_id: REQUESTER, sponsor_id: 'me', status: 'pending', message: 'please', created_at: '2026-12-20T00:00:00Z' }]
      : [];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route('**/rest/v1/**', (route: Route) => route.fulfill({
    contentType: 'application/json',
    headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
    body: (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object') ? 'null' : '[]',
  }));
}

test('no menu, drawer or docs entry leads to them', async ({ page }) => {
  for (const path of ['/en/', '/es/']) {
    await page.goto(path);
    await expect(page.locator('#menu-sponsoring, #menu-sponsored-by')).toHaveCount(0);
    await expect(page.locator('a[href*="/docs/sponsorships"], a[href*="/docs/sponsor-pools"], a[href*="/community/donate"], a[href*="/comunidad/donar"]')).toHaveCount(0);
  }
  await page.goto('/es/docs/');
  await expect(page.locator('a[href*="/docs/sponsorships"], a[href*="/docs/sponsor-pools"]')).toHaveCount(0);
});

test('their pages still open by link, noindex', async ({ page }) => {
  for (const path of ['/en/docs/sponsorships/', '/es/docs/sponsor-pools/', '/en/community/donate/', '/es/comunidad/donar/']) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(200);
    await expect(page.locator('meta[name="robots"]'), path).toHaveAttribute('content', /noindex/);
  }
});

test('the donate page takes no new donation and says so', async ({ page }) => {
  await page.goto('/es/comunidad/donar/');
  await expect(page.locator('#donate-closed')).toContainText('ya no acepta nuevas donaciones');
  await expect(page.locator('#donate-pools')).toBeHidden();
});

test('the sponsoring page keeps own keys and what exists, offers nothing new for others', async ({ authedPage: page }) => {
  await mockSponsoring(page);
  await page.goto('/en/profile/sponsoring/');
  await expect(page.locator('#add-cred-btn')).toBeVisible(); // own keys, as before
  await expect(page.locator('#add-ben-btn, #pool-add-btn, #sponsorship-tour, #replay-tour')).toHaveCount(0);
  await expect(page.locator('#bens-closed')).toContainText('no longer takes new donations');
  await expect(page.locator('#requests-list')).toContainText('please');
  await expect(page.locator('#requests-list [data-approve]')).toHaveCount(0);
  await expect(page.locator('#requests-list [data-reject]')).toHaveCount(1);
});

test('a beneficiary cannot ask for a new sponsorship', async ({ authedPage: page }) => {
  await mockSponsoring(page);
  await page.goto('/es/perfil/patrocinado-por/');
  await expect(page.locator('#request-btn')).toHaveCount(0);
  await expect(page.locator('#requests-closed')).toContainText('ya no acepta');
});

test('the Bioblitz console page opens by URL but is not in the sidebar', async ({ page }) => {
  const res = await page.goto('/en/console/bioblitz/');
  expect(res?.status()).toBe(200);
  await expect(page.locator('[data-console-sidebar] a[href="/en/console/bioblitz/"], [data-console-mobile-sidebar] a[href="/en/console/bioblitz/"]')).toHaveCount(0);
});

test('an existing pool can be lowered or paused, not raised', async ({ authedPage: page }) => {
  const patches: Record<string, unknown>[] = [];
  await page.route('**/functions/v1/sponsorships/**', (route: Route) => {
    if (route.request().method() === 'PATCH') {
      patches.push(JSON.parse(route.request().postData() ?? '{}'));
      return route.fulfill({ contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
  await page.route('**/rest/v1/**', (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith('/sponsor_pools')
      ? [{ id: 'pool-1', credential_id: 'c1', total_cap: 100, used: 10, monthly_reset: false, status: 'active', preferred_model: 'claude-haiku-4-5', daily_user_cap: 10, created_at: '2026-12-01T00:00:00Z' }]
      : [];
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object') ? 'null' : JSON.stringify(body),
    });
  });
  await page.goto('/en/profile/sponsoring/');
  await page.locator('[data-pool-edit="pool-1"]').click();
  const cap = page.locator('#edit-pool-cap');
  await expect(cap).toHaveAttribute('max', '100');
  await cap.evaluate((el: HTMLInputElement) => { el.value = '5000'; el.max = '1000000'; });
  await page.locator('#edit-pool-dialog form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  await expect(page.locator('#edit-pool-error')).toContainText('no longer takes new donations');
  expect(patches).toEqual([]);
  await cap.fill('50');
  await page.locator('#edit-pool-dialog form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toMatchObject({ total_cap: 50 });
});

test('a key added while sponsoring is hidden is set for the owner\'s own identifications', async ({ authedPage: page }) => {
  const personal: Record<string, unknown>[] = [];
  await page.route('**/functions/v1/sponsorships/**', (route: Route) => {
    const req = route.request();
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/credentials')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: 'cred-new', label: 'mine', kind: 'api_key' }) });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
  await page.route('**/rest/v1/**', (route: Route) => {
    if (new URL(route.request().url()).pathname.endsWith('/rpc/set_credential_personal')) {
      personal.push(JSON.parse(route.request().postData() ?? '{}'));
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': '*/0', 'access-control-expose-headers': 'content-range' },
      body: (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object') ? 'null' : '[]',
    });
  });
  await page.goto('/en/profile/sponsoring/');
  await page.locator('#add-cred-btn').click();
  await page.locator('#cred-label-input').fill('mine');
  await page.locator('#cred-secret-input').fill('sk-ant-api03-test');
  await page.locator('#add-cred-dialog form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  await expect.poll(() => personal.length).toBe(1);
  expect(personal[0]).toMatchObject({ p_credential_id: 'cred-new', p_use_personally: true });
});

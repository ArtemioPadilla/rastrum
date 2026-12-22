import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// Names on the 30-day leaderboard and the recent feed follow each person's
// setting: they come from member_names() for a signed-in reader, and a
// visitor's page never asks.
// Backend mocked; nothing here touches production.

const VIEWER = '33333333-3333-4333-8333-333333333333';
const ROWS = [
  { user_id: 'u-1', username: 'ana', avatar_url: null, country_code: 'MX', karma_30d: 40, species_count: 5 },
  { user_id: 'u-2', username: 'beto', avatar_url: null, country_code: 'MX', karma_30d: 30, species_count: 3 },
];
const account = { id: VIEWER, aud: 'authenticated', role: 'authenticated', email: 'lb@e2e.test' };

async function backend(page: Page, signedIn: boolean, names: () => Promise<unknown[]> = async () => []) {
  const asked: string[] = [];
  if (signedIn) {
    await page.addInitScript((user) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
      access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user,
    })), account);
  }
  await dismissConsent(page);
  await page.route(/\/auth\/v1\//, (r) => (signedIn && r.request().url().includes('/user')
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(account) })
    : r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' })));
  await page.route(/\/rest\/v1\//, async (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith('/rpc/member_names')) {
      // The header asks for the reader's own name; count the list's request.
      const ids = (r.request().postDataJSON()?.p_ids ?? []) as string[];
      if (ids.includes(VIEWER)) return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      asked.push(url.pathname);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(await names()) });
    }
    if (url.pathname.endsWith('/karma_leaderboard_30d')) {
      expect(url.searchParams.get('select') ?? '').not.toContain('display_name');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ROWS) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  return asked;
}

test('a visitor sees usernames and makes no extra request (390 px)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const asked = await backend(page, false);
  await page.goto('/en/community/leaderboard/?window=month');
  const first = page.locator('#leaderboard-root tbody tr').first();
  await expect(first).toContainText('@ana');
  await page.waitForLoadState('networkidle');
  expect(asked).toEqual([]);
  await expect(first).not.toContainText('Ana');
});

test('a signed-in reader gets the names a member may see, painted once (390 px)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const asked = await backend(page, true, async () => { await answered; return [{ id: 'u-1', display_name: 'Ana Pérez' }]; });
  await page.goto('/en/community/leaderboard/?window=month');
  // No row is painted with a username where a name will go.
  await expect.poll(() => asked.length).toBe(1);
  await expect(page.locator('#leaderboard-root tbody tr')).toHaveCount(0);
  answer();
  const rows = page.locator('#leaderboard-root tbody tr');
  await expect(rows.first()).toContainText('@ana');
  await expect(rows.first()).toContainText('Ana Pérez');
  // beto's name is hidden by his setting: his username stands alone.
  await expect(rows.nth(1)).toContainText('@beto');
  const handle = rows.first().locator('a span').first();
  const box = await handle.boundingBox();
  await page.waitForTimeout(300);
  expect(await handle.boundingBox()).toEqual(box);
});

test('a visitor on the recent feed sees usernames and makes no extra request (390 px)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const asked: string[] = [];
  await dismissConsent(page);
  await page.route(/\/auth\/v1\//, (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' }));
  await page.route(/\/rest\/v1\//, (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.includes('/rpc/member_names')) asked.push(url.pathname);
    if (url.pathname.endsWith('/observations')) {
      expect(url.searchParams.get('select') ?? '').not.toContain('display_name');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{
        id: 'o-1', observed_at: '2026-12-01T10:00:00Z', state_province: 'Oaxaca', observer_id: 'u-1',
        content_sensitive: false, vital_status: null, location_public: null,
        identifications: [{ scientific_name: 'Canis latrans', is_primary: true, is_research_grade: false, confidence: 0.9, taxa: { common_name_es: 'Coyote', common_name_en: 'Coyote' } }],
        media_files: [],
        users: { id: 'u-1', username: 'ana', profile_public: true, profile_privacy: null, avatar_url: null, karma_total: 1 },
      }]) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/en/explore/recent/');
  await expect(page.getByText('Coyote').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(asked).toEqual([]);
});

/**
 * Follow requests in the inbox: a private profile (or a collaborator
 * request) leaves a pending follow, and the followee accepts or rejects it
 * here, through the follow Edge Function. Mocked backend; EN and ES;
 * keyboard and screen-reader behaviour.
 */
import { test, expect } from './fixtures/auth';
import type { Page } from '@playwright/test';

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const REQUESTS = [
  { follower_id: 'f-1', tier: 'collaborator', requested_at: '2026-12-21T10:00:00Z' },
  { follower_id: 'f-2', tier: 'follower', requested_at: '2026-12-20T10:00:00Z' },
];
const USERS = [
  { id: 'f-1', username: 'ana', display_name: 'Ana', avatar_url: null },
  { id: 'f-2', username: 'beto', display_name: 'Beto', avatar_url: null },
];

async function mockBackend(page: Page, followStatus = 200, blocked: string[] = []) {
  const calls: Array<Record<string, unknown>> = [];
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/auth/v1/user*', (r) => r.fulfill(json({ id: ME, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' })));
  await page.route('**/rest/v1/notifications*', (r) => r.fulfill(json([])));
  await page.route('**/rest/v1/follows*', (r) => r.fulfill(json(REQUESTS)));
  await page.route('**/rest/v1/users*', (r) => r.fulfill(json(USERS)));
  // Names follow each person's setting: they come from member_names().
  await page.route('**/rest/v1/rpc/member_names*', (r) => r.fulfill(json(USERS.map(({ id, display_name }) => ({ id, display_name })))));
  await page.route('**/rest/v1/blocks*', (r) => r.fulfill(json(blocked.map((id) => ({ blocked_id: id })))));
  await page.route('**/functions/v1/follow*', async (r) => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 200, body: 'ok' });
    calls.push(JSON.parse(r.request().postData() ?? '{}'));
    return r.fulfill(json(followStatus === 200 ? { ok: true } : { error: 'nope' }, followStatus));
  });
  return calls;
}

test('a request is accepted from the keyboard and announced (en)', async ({ authedPage: page }) => {
  const calls = await mockBackend(page);
  await page.goto('/en/inbox/');
  const section = page.getByRole('region', { name: 'Follow requests' });
  await expect(section).toBeVisible();
  await expect(section.getByRole('listitem')).toHaveCount(2);
  await expect(section.getByRole('listitem').first()).toContainText('see your private observations');

  const accept = section.getByRole('button', { name: "Accept Ana's follow request" });
  await accept.focus();
  await page.keyboard.press('Enter');

  await expect(section.getByRole('listitem')).toHaveCount(1);
  expect(calls).toEqual([{ action: 'accept', follower_id: 'f-1' }]);
  await expect(page.locator('#inbox-requests-status')).toHaveText("You accepted Ana's request");
  await expect(section.getByRole('button', { name: "Accept Beto's follow request" })).toBeFocused();
});

test('the last request is rejected and focus goes to the heading (es)', async ({ authedPage: page }) => {
  const calls = await mockBackend(page);
  await page.goto('/es/bandeja/');
  const section = page.getByRole('region', { name: 'Solicitudes para seguirte' });
  await section.getByRole('button', { name: 'Rechazar la solicitud de Ana' }).click();
  await section.getByRole('button', { name: 'Rechazar la solicitud de Beto' }).click();
  expect(calls).toEqual([
    { action: 'reject', follower_id: 'f-1' },
    { action: 'reject', follower_id: 'f-2' },
  ]);
  await expect(section.getByRole('listitem')).toHaveCount(0);
  await expect(page.locator('#inbox-requests-heading')).toBeFocused();
  await expect(page.locator('#inbox-requests-status')).toHaveText('Rechazaste la solicitud de Beto');
});

test('a failed answer keeps the request and says so (en)', async ({ authedPage: page }) => {
  await mockBackend(page, 500);
  await page.goto('/en/inbox/');
  const section = page.getByRole('region', { name: 'Follow requests' });
  const accept = section.getByRole('button', { name: "Accept Ana's follow request" });
  await accept.click();
  await expect(section.getByRole('alert').first()).toHaveText('Could not update this request. Please try again.');
  await expect(section.getByRole('listitem')).toHaveCount(2);
  await expect(accept).toBeEnabled();
});

test('a request from someone the user blocked is not shown (en)', async ({ authedPage: page }) => {
  await mockBackend(page, 200, ['f-1']);
  await page.goto('/en/inbox/');
  const section = page.getByRole('region', { name: 'Follow requests' });
  await expect(section.getByRole('listitem')).toHaveCount(1);
  await expect(section).not.toContainText('Ana');
});

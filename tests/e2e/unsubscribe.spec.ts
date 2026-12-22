/**
 * Email unsubscribe page: no sign-in, nothing happens until the reader
 * confirms, then one POST to email-unsubscribe with the link's uid + token.
 */
import { test, expect } from '@playwright/test';

const UID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'a'.repeat(64);

test('a malformed link shows "invalid" and cannot submit', async ({ page }) => {
  await page.goto('/en/unsubscribe/?uid=nope&token=PLACEHOLDER');
  await expect(page.locator('#unsubscribe-confirm')).toBeDisabled();
  await expect(page.locator('#unsubscribe-status')).toContainText('not valid');
});

test('confirming POSTs uid + token once and shows the done state (ES)', async ({ page }) => {
  const posts: string[] = [];
  await page.route('**/functions/v1/email-unsubscribe', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } });
    posts.push(route.request().postData() ?? '');
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"ok":true}' });
  });
  await page.goto(`/es/cancelar-suscripcion/?uid=${UID}&token=${TOKEN}`);
  await page.waitForTimeout(300);
  expect(posts).toEqual([]); // opening the link changes nothing
  await page.locator('#unsubscribe-confirm').click();
  await expect(page.locator('#unsubscribe-done')).toBeVisible();
  expect(posts.map((p) => JSON.parse(p))).toEqual([{ uid: UID, token: TOKEN }]);
});

test('a refused token shows "invalid"', async ({ page }) => {
  await page.route('**/functions/v1/email-unsubscribe', (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
    : route.fulfill({ status: 403, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"error":"invalid_token"}' }));
  await page.goto(`/en/unsubscribe/?uid=${UID}&token=${TOKEN}`);
  await page.locator('#unsubscribe-confirm').click();
  await expect(page.locator('#unsubscribe-status')).toContainText('not valid');
  await expect(page.locator('#unsubscribe-done')).toBeHidden();
});

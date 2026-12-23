/**
 * The sign-in form says what to do next when a request fails, in the
 * page's language, and keeps apart the cases a person acts on differently.
 * The server's own text never reaches the page. Backend mocked.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

const RAW = 'raw-server-detail-7f3a';

async function requestCode(page: Page, path: string) {
  await dismissConsent(page);
  await page.goto(path);
  await page.locator('#email').fill('someone@example.org');
  await page.locator('#email-form').evaluate((f: HTMLFormElement) => f.requestSubmit());
}

test('too many attempts: wait, in English', async ({ page }) => {
  await page.route('**/auth/v1/otp*', (r) => r.fulfill({
    status: 429, contentType: 'application/json',
    body: JSON.stringify({ error_code: 'over_email_send_rate_limit', msg: RAW }),
  }));
  await requestCode(page, '/en/sign-in/');
  const err = page.locator('#email-err');
  await expect(err).toHaveText(/Too many attempts\. Wait a few minutes/);
  await expect(err).not.toContainText(RAW);
  await expect(page.locator('#send-btn')).toBeEnabled();
});

test('no connection: check the internet, in Spanish', async ({ page }) => {
  await page.route('**/auth/v1/otp*', (r) => r.abort('internetdisconnected'));
  await requestCode(page, '/es/ingresar/');
  await expect(page.locator('#email-err')).toHaveText(/Sin conexión\. Revisa tu internet/);
});

test('anything else: a general sentence, never the server text', async ({ page }) => {
  await page.route('**/auth/v1/otp*', (r) => r.fulfill({
    status: 500, contentType: 'application/json',
    body: JSON.stringify({ error_code: 'unexpected_failure', msg: RAW }),
  }));
  await requestCode(page, '/en/sign-in/');
  const err = page.locator('#email-err');
  await expect(err).toHaveText(/couldn't sign you in/);
  await expect(err).not.toContainText(RAW);
});

test('a wrong or expired code: check it or ask for a new one', async ({ page }) => {
  await page.route('**/auth/v1/otp*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/auth/v1/verify*', (r) => r.fulfill({
    status: 403, contentType: 'application/json',
    body: JSON.stringify({ error_code: 'otp_expired', msg: RAW }),
  }));
  await requestCode(page, '/en/sign-in/');
  await page.locator('#code').fill('123456');
  await page.locator('#code-form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  const err = page.locator('#code-err');
  await expect(err).toHaveText(/wrong or has expired.*send a new one/);
  await expect(err).not.toContainText(RAW);
});

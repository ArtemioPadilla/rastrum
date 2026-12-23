/**
 * An observation saved without a place is not stuck on the device:
 *  - Observe says it has no place and links to adding one;
 *  - My observations says what is missing and goes straight there;
 *  - the local page takes the device's location, or coordinates typed by
 *    hand (no map tiles needed), never (0,0); then it uploads and says so;
 *  - offline, or signed out, the place is kept and the page says when it goes up;
 *  - the sign-out warning says it needs a place, not "wait until it uploads".
 * The server is mocked; nothing leaves the test. Runs on desktop and phone.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent, collectPageErrors, mockIdentify } from './fixtures/journey-helpers';

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const PLACE = { latitude: 17.0651, longitude: -96.7236 };

type Sent = { location?: string; location_source?: string; id?: string };

async function mockServer(page: Page): Promise<Sent[]> {
  const sent: Sent[] = [];
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    if (req.method() === 'POST' && url.pathname === '/rest/v1/observations') {
      const body = req.postDataJSON() as Sent | Sent[];
      const row = Array.isArray(body) ? body[0] : body;
      sent.push(row);
      return route.fulfill({ status: 201, headers: cors, contentType: 'application/json', body: JSON.stringify([{ ...row, sync_status: 'synced' }]) });
    }
    if (req.method() !== 'GET' && req.method() !== 'HEAD') return route.fulfill({ status: 201, headers: cors, contentType: 'application/json', body: '[]' });
    return route.fulfill({ headers: cors, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/storage/v1/**', (route) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ Key: 'media/x.jpg' }) }));
  // A build with R2 asks for a presigned URL and PUTs the file there.
  await page.route('**/functions/v1/get-upload-url', (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers: cors })
    : route.fulfill({ status: 200, headers: cors, contentType: 'application/json',
      body: JSON.stringify({ uploadUrl: 'https://r2-upload.e2e.invalid/put', publicUrl: 'https://media.rastrum.org/e2e/flor.jpg', key: 'e2e/flor.jpg' }) }));
  await page.route('https://r2-upload.e2e.invalid/**', (route) => route.fulfill({ status: 200, headers: cors, body: '' }));
  await page.route(/\/functions\/v1\/(?!identify|get-upload-url)/, (route) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' }));
  return sent;
}

async function saveWithoutPlace(page: Page, path: string) {
  await mockIdentify(page);
  await page.goto(path);
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 240;
    c.getContext('2d')!.fillRect(0, 0, 320, 240);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  await page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
  await page.locator('#obs2-save-btn').click({ timeout: 20_000 });
  await expect(page.locator('#obs2-success')).toBeVisible();
}

function rows(page: Page): Promise<Array<{ id: string; sync_status: string; data: { location: { lat: number; lng: number } } }>> {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('rastrum-v1');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const all = req.result.transaction('observations').objectStore('observations').getAll();
      all.onsuccess = () => { resolve(all.result); req.result.close(); };
    };
  }));
}

test.beforeEach(async ({ page }) => {
  await dismissConsent(page);
  await page.addInitScript(() => { try { localStorage.setItem('rastrum.onboarding.seen', 'v1'); } catch { /* noop */ } });
});

test('Spanish: from Observe without a location to the observation uploaded with the device\'s place', async ({ authedPage: page }) => {
  const errors = collectPageErrors(page);
  const sent = await mockServer(page);
  await saveWithoutPlace(page, '/es/observar/');
  await expect(page.locator('#obs2-success')).toContainText('Guardada en este dispositivo, sin lugar.');
  await expect(page.locator('#obs2-success [data-add-place]')).toHaveText('Agregar lugar');
  expect((await rows(page))[0].sync_status).toBe('draft');

  await page.goto('/es/perfil/observaciones/');
  const row = page.locator('li[data-obs-id]').filter({ has: page.locator('[data-needs-place]') });
  await expect(row.locator('[data-needs-place]')).toHaveText('Falta el lugar');
  await row.locator('[data-add-place-id]').click();

  await expect(page).toHaveURL(/\/es\/perfil\/observaciones\/local\/\?id=.+&place=1/);
  const box = page.locator('#local-obs-place');
  await expect(box).toBeVisible();
  await expect(box).toContainText('este dispositivo no tenía tu ubicación al guardarla');
  await expect(page.locator('#local-obs-retry')).toBeHidden();
  await expect(page.locator('#local-obs-place-here')).toBeFocused();

  // (0,0) is never a place.
  await page.locator('#local-obs-place-input').fill('0, 0');
  await page.locator('#local-obs-place-typed button[type="submit"]').click();
  await expect(page.locator('#local-obs-place-status')).toContainText('Eso no es un lugar');
  expect((await rows(page))[0].sync_status).toBe('draft');

  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ ...PLACE, accuracy: 9 });
  await page.locator('#local-obs-place-here').click();
  await expect(page.locator('#local-obs-place-status')).toHaveText('Lugar guardado y observación subida.');
  expect(sent).toHaveLength(1);
  expect(sent[0].location).toBe('SRID=4326;POINT(-96.7236 17.0651)');
  expect(sent[0].location_source).toBe('gps');
  expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
});

test('English, offline: coordinates typed by hand are kept and go up with the connection', async ({ authedPage: page }) => {
  const sent = await mockServer(page);
  await saveWithoutPlace(page, '/en/observe/');
  const [{ id }] = await rows(page);
  await page.goto(`/en/profile/observations/local/?id=${id}&place=1`);
  await expect(page.locator('#local-obs-place')).toContainText('this device had no location when you saved it');
  await page.context().setOffline(true);
  await page.locator('#local-obs-place-input').fill('17.0651, -96.7236');
  await page.locator('#local-obs-place-input').press('Enter');
  await expect(page.locator('#local-obs-place-status')).toHaveText('Place saved. It uploads when there is a connection.');
  // It waits to upload now: the place controls go, Retry and the pill say so.
  await expect(page.locator('#local-obs-status-pill')).toHaveText('Pending');
  await expect(page.locator('#local-obs-retry')).toBeVisible();
  await expect(page.locator('#local-obs-place-typed')).toBeHidden();
  const [saved] = await rows(page);
  expect(saved.sync_status).toBe('pending');
  expect(saved.data.location).toMatchObject({ lat: 17.0651, lng: -96.7236 });
  expect(sent).toHaveLength(0);
});

test('signing out with a draft without a place says it needs a place, not that it will upload', async ({ authedPage: page }) => {
  await mockServer(page);
  await saveWithoutPlace(page, '/en/observe/');
  await page.goto('/en/profile/observations/');
  await page.locator('#sign-out-btn').evaluate((el: HTMLElement) => el.click());
  const dialog = page.getByRole('dialog').filter({ hasText: 'Observations not uploaded yet' });
  await expect(dialog).toContainText('1 observation here has no place yet, so it can\'t upload');
  await expect(dialog).not.toContainText('Stay signed in until it has uploaded');
});

test('signed out, the place is kept in this browser and goes up after signing in', async ({ page }) => {
  await saveWithoutPlace(page, '/es/observar/');
  const [{ id }] = await rows(page);
  await page.goto(`/es/perfil/observaciones/local/?id=${id}&place=1`);
  await page.locator('#local-obs-place-input').fill('17.0651 -96.7236');
  await page.locator('#local-obs-place-typed button[type="submit"]').click();
  await expect(page.locator('#local-obs-place-status')).toHaveText('Lugar guardado en este navegador. Se sube cuando inicies sesión aquí.');
  expect((await rows(page))[0].sync_status).toBe('pending');
});

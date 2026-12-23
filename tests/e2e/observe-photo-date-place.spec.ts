/**
 * Observe uses a photo's own date and place (EXIF), with real JPEGs made by
 * scripts/make-exif-fixtures.mjs:
 *  - an old photo with GPS: its date and place are saved, not now and here;
 *  - an old photo without GPS: the page asks whether it was here, and until
 *    it is answered the observation has no place (a draft); both answers work;
 *  - a photo just taken, without GPS: no question, where the person is now;
 *  - two photos far apart: one sentence says so, without blocking.
 * `identify` is mocked and nothing is synced (the save happens offline).
 */
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissConsent, collectPageErrors, mockIdentify } from './fixtures/journey-helpers';
import { test as authTest } from './fixtures/auth';
import { seedOutbox } from './fixtures/outbox';

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

const FIXTURES = join(process.cwd(), 'tests/e2e/fixtures/photos');
const jpeg = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: readFileSync(join(FIXTURES, name)) });
const TAKEN_AT = '2026-12-03T13:15:00.000Z';
const HERE = { latitude: 21.15, longitude: -86.85 };

test.use({ geolocation: { ...HERE, accuracy: 10 }, permissions: ['geolocation'] });

async function open(page: Page, path: string) {
  await dismissConsent(page);
  await mockIdentify(page);
  await page.goto(path);
}

async function saveAndRead(page: Page, offline = true) {
  // A guest's observation never syncs; offline keeps it so even if that changed.
  if (offline) await page.context().setOffline(true);
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  return readRows(page);
}

type Row = { sync_status: string; data: { observedAt?: string; observedAtPending?: boolean; createdAt: string; location: { lat: number; lng: number; capturedFrom: string } } };

function readRows(page: Page): Promise<Row[]> {
  return page.evaluate(() => new Promise<Row[]>((resolve, reject) => {
    const req = indexedDB.open('rastrum-v1');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const all = req.result.transaction('observations').objectStore('observations').getAll();
      all.onsuccess = () => { resolve(all.result); req.result.close(); };
    };
  }));
}

test('an old photo with GPS keeps its own date and place, in Spanish', async ({ page }) => {
  const errors = collectPageErrors(page);
  await open(page, '/es/observar/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));

  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#obs2-when-text')).toContainText('de la foto');
  await expect(page.locator('#obs2-when-text')).toContainText('2026');
  await expect(page.locator('#obs2-gps-status')).toContainText('19.4333');
  await expect(page.locator('#obs2-where-src')).toContainText('de la foto');
  await expect(page.locator('#obs2-where-ask')).toBeHidden();

  const rows = await saveAndRead(page);
  expect(rows).toHaveLength(1);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('exif');
  expect(rows[0].data.location.lat).toBeCloseTo(19.4333, 3);
  expect(rows[0].sync_status).not.toBe('draft');
  expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
});

test('an old photo without GPS asks, and "Yes, here" uses where the person is', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });

  const ask = page.locator('#obs2-where-ask');
  await expect(ask).toBeVisible();
  await expect(page.locator('#obs2-where-ask-text')).toHaveText(/^This photo is from December 3(, 2026)? and doesn't say where it was taken\. Was it here\?$/);
  // Unanswered, the current position is not used.
  await expect(page.locator('#obs2-gps-status')).toContainText('No place yet');

  await page.locator('#obs2-where-ask').getByRole('button', { name: 'Yes, here' }).click();
  await expect(ask).toBeHidden();
  await expect(page.locator('#obs2-gps-status')).toContainText('21.1500');
  await expect(page.locator('#obs2-where-src')).toContainText('where you are now');

  const rows = await saveAndRead(page);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('gps');
  expect(rows[0].sync_status).not.toBe('draft');
});

test('an old photo without GPS, unanswered, saves a draft without a place', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-where-ask')).toBeVisible({ timeout: 15_000 });

  // The first Save shows the question instead of saving without a place.
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-where-here')).toBeFocused();
  await expect(page.locator('#obs2-success')).toBeHidden();

  // The second saves as it is: a draft without a place.
  const rows = await saveAndRead(page);
  expect(rows[0].sync_status).toBe('draft');
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
});

test('an old photo without GPS: "Pick on the map" opens the map, and the pick is saved', async ({ page }) => {
  await open(page, '/es/observar/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-where-ask-text')).toHaveText(/^Esta foto es del 3 de diciembre( de 2026)? y no dice dónde se tomó\. ¿Fue aquí\?$/, { timeout: 15_000 });

  await page.locator('#obs2-where-ask').getByRole('button', { name: 'Elegir en el mapa' }).click();
  await expect(page.locator('[data-mappicker-modal="obs2-map"]')).toBeVisible();
  // The map itself is not under test: the pick arrives as the picker sends it.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('[data-mappicker-modal="obs2-map"]')?.classList.add('hidden');
    window.dispatchEvent(new CustomEvent('rastrum:mappicker-save', { detail: { id: 'obs2-map', coords: { lat: 17.06, lng: -96.72 } } }));
  });
  await expect(page.locator('#obs2-where-ask')).toBeHidden();
  await expect(page.locator('#obs2-where-src')).toContainText('elegido en el mapa');

  const rows = await saveAndRead(page);
  expect(rows[0].data.location.capturedFrom).toBe('manual');
  expect(rows[0].data.location.lat).toBeCloseTo(17.06, 5);
});

test('a photo just taken keeps the one-tap flow: no question, the current position', async ({ page }) => {
  // Five minutes after the photo.
  await page.clock.setFixedTime(new Date(Date.parse(TAKEN_AT) + 5 * 60_000));
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#obs2-gps-status')).toContainText('21.1500');
  await expect(page.locator('#obs2-where-ask')).toBeHidden();

  const rows = await saveAndRead(page);
  expect(rows[0].data.location.capturedFrom).toBe('gps');
  expect(rows[0].sync_status).not.toBe('draft');
});

test('the date can be changed by keyboard, and the change is saved', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));
  await expect(page.locator('#obs2-when-text')).toContainText('from the photo', { timeout: 15_000 });

  const change = page.getByRole('button', { name: 'Change the date' });
  await expect(change).toHaveAttribute('aria-expanded', 'false');
  await change.focus();
  await page.keyboard.press('Enter');
  await expect(change).toHaveAttribute('aria-expanded', 'true');
  const input = page.getByLabel('Date and time of the observation');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('2026-12-03T13:15');

  await input.fill('2999-01-01T10:00');
  await input.dispatchEvent('change');
  await expect(page.locator('#obs2-when-error')).toContainText('between 1970 and now');
  await expect(page.locator('#obs2-when-text')).toContainText('from the photo');
  // Saving now would record the photo's date while the error says otherwise: the form waits.
  await page.locator('#obs2-save-btn').click();
  await expect(input).toBeFocused();
  await expect(page.locator('#obs2-success')).toBeHidden();

  await input.fill('2026-12-02T10:30');
  await input.dispatchEvent('change');
  await expect(page.locator('#obs2-when-text')).toContainText('set by you');

  const rows = await saveAndRead(page);
  expect(rows[0].data.observedAt).toBe('2026-12-02T10:30:00.000Z');
});

test('closing the date editor drops an invalid date, and Save works again', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));
  await expect(page.locator('#obs2-when-text')).toContainText('from the photo', { timeout: 15_000 });
  const change = page.getByRole('button', { name: 'Change the date' });
  await change.click();
  const input = page.getByLabel('Date and time of the observation');
  await input.fill('2999-01-01T10:00');
  await input.dispatchEvent('change');
  await expect(page.locator('#obs2-when-error')).toBeVisible();
  await change.click();
  await expect(page.locator('#obs2-when-error')).toBeHidden();

  const rows = await saveAndRead(page);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
});

test("new photos replace a date typed for the last ones", async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('far-gps.jpg'));
  await expect(page.locator('#obs2-when-text')).toContainText('from the photo', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Change the date' }).click();
  const input = page.getByLabel('Date and time of the observation');
  await input.fill('2026-12-02T10:30');
  await input.dispatchEvent('change');
  await expect(page.locator('#obs2-when-text')).toContainText('set by you');

  await page.evaluate(async (bytes) => {
    const file = new File([new Uint8Array(bytes)], 'otra.jpg', { type: 'image/jpeg' });
    document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
  }, [...jpeg('old-gps.jpg').buffer]);
  await expect(page.locator('#obs2-when-text')).toContainText('from the photo');
  await expect(page.locator('#obs2-when-edit')).toBeHidden();
  await expect(page.locator('#obs2-gps-status')).toContainText('19.4333');
});

test('photos a day and more than 1 km apart: one sentence says so, nothing blocks', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', [jpeg('old-gps.jpg'), jpeg('far-gps.jpg')]);
  const note = page.locator('#obs2-when-note');
  await expect(note).toContainText('different days', { timeout: 15_000 });
  await expect(note).toContainText('more than 1 km apart');
  await expect(page.locator('#obs2-gps-status')).toContainText('19.4333');

  const rows = await saveAndRead(page);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
});

test('the date and place controls are at least 44 px tall', async ({ page }) => {
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-where-ask')).toBeVisible({ timeout: 15_000 });
  for (const id of ['#obs2-when-change', '[data-mappicker-open="obs2-map"]', '#obs2-where-here', '#obs2-where-map']) {
    const box = await page.locator(id).boundingBox();
    expect(box?.height ?? 0, id).toBeGreaterThanOrEqual(44);
  }
});

test.describe('location access denied', () => {
  test.use({ permissions: [] });

  test('the question is not contradicted by a GPS error, and "Yes, here" then says why there is no place', async ({ page, context }) => {
    await context.clearPermissions();
    await open(page, '/en/observe/');
    await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
    await expect(page.locator('#obs2-where-ask')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#obs2-gps-status')).toHaveText('No place yet');

    await page.locator('#obs2-where-ask').getByRole('button', { name: 'Yes, here' }).click();
    await expect(page.locator('#obs2-where-ask')).toBeHidden();
    await expect(page.locator('#obs2-gps-status')).toContainText(/permission denied|Could not get location/);
  });
});

/** Holds the date-and-place reader's download for `ms`, as a slow connection would. */
async function slowReader(page: Page, ms: number) {
  await page.route('**/_astro/observe-when-where*', async (route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  });
}

test('a quick Save on a slow connection waits for the photo to be read', async ({ page }) => {
  await slowReader(page, 2_000);
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#obs2-when-text')).not.toContainText('from the photo');

  // Online: the reader is still downloading when Save is tapped.
  const rows = await saveAndRead(page, false);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('exif');
  expect(rows[0].data.observedAtPending).toBeUndefined();
});

test('a slow read that ends with an old photo and no place asks before saving', async ({ page }) => {
  await slowReader(page, 2_000);
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-where-ask')).toBeVisible();
  await expect(page.locator('#obs2-where-here')).toBeFocused();
  await expect(page.locator('#obs2-success')).toBeHidden();
});

/** The outbox rows, once `done` holds for every one of them. */
async function rowsWhen(page: Page, done: (r: Row) => boolean): Promise<Row[]> {
  let rows: Row[] = [];
  await expect.poll(async () => {
    rows = await readRows(page);
    return rows.length > 0 && rows.every(done);
  }, { timeout: 15_000 }).toBe(true);
  return rows;
}

test("a read slower than the wait: saved, then the stored photo's own date and place are read", async ({ page }) => {
  await slowReader(page, 30_000);
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible({ timeout: 10_000 });

  const rows = await rowsWhen(page, (r) => r.data.observedAtPending === false);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('exif');
  expect(rows[0].sync_status).not.toBe('draft');
});

test('a read slower than the wait, a photo just taken without GPS: the position the device had is kept', async ({ page }) => {
  await page.clock.setFixedTime(new Date(Date.parse(TAKEN_AT) + 5 * 60_000));
  await slowReader(page, 30_000);
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-no-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible({ timeout: 10_000 });

  const rows = await rowsWhen(page, (r) => r.data.observedAtPending === false);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('gps');
  expect(rows[0].sync_status).not.toBe('draft');
});

authTest("the pending list shows the photo's date, not the day it was saved", async ({ authedPage: page }) => {
  await page.addInitScript(() => localStorage.setItem('rastrum.onboarding.seen', 'v1'));
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route) => route.fulfill({ contentType: 'application/json', body: '[]' }));
  await page.goto('/es/perfil/observaciones/');
  await seedOutbox(page, { observations: [{
    id: 'local-photo-date', observer_kind: 'user', sync_status: 'pending', created_at: '2026-12-22T09:00:00Z',
    data: { observerRef: { kind: 'user', id: ME }, createdAt: '2026-12-22T09:00:00Z', observedAt: TAKEN_AT },
  }] });
  await page.reload();
  const list = page.locator('main');
  await expect(list).toContainText(new Date(TAKEN_AT).toLocaleDateString('es'));
  await expect(list).not.toContainText(new Date('2026-12-22T09:00:00Z').toLocaleDateString('es'));
});

test('a reader that cannot load is not "no date or place": saved held for the sync, which reads it once the reader loads', async ({ page }) => {
  // The chunk with exifr fails, as a stale chunk after a deploy or offline before it was cached would.
  await page.route('**/_astro/*.js', async (route) => {
    const res = await route.fetch();
    const body = await res.text();
    if (body.includes('Invalid input argument')) return route.abort();
    return route.fulfill({ response: res, body });
  });
  await open(page, '/en/observe/');
  await page.setInputFiles('#dz-gallery-input', jpeg('old-gps.jpg'));
  await expect(page.locator('#obs2-save-btn')).toBeVisible({ timeout: 15_000 });
  // The form does not claim anything came from the photo.
  await expect(page.locator('#obs2-when-text')).toHaveText('Now, when you save');
  await expect(page.locator('#obs2-where-src')).not.toContainText('from the photo');
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible({ timeout: 10_000 });

  const held = await readRows(page);
  expect(held[0].sync_status).toBe('draft');
  expect(held[0].data.observedAtPending).toBe(true);
  expect(held[0].data.observedAt).toBeUndefined();

  // Next visit, the reader loads: the sync reads the stored photo.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await mockIdentify(page);
  await page.reload();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const rows = await rowsWhen(page, (r) => r.data.observedAtPending === false);
  expect(rows[0].data.observedAt).toBe(TAKEN_AT);
  expect(rows[0].data.location.capturedFrom).toBe('exif');
});

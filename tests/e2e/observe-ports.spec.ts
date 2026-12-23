/**
 * Three things Observe took over from the classic form: the funnel's
 * `observation_saved` event, the warning when a record is far outside the
 * species' known range, and the EXIF-only photo praise. `identify`, the taxa
 * lookup and the range RPC are mocked; the visitor has no account, so the
 * observation stays on this device and nothing is synced.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent, collectPageErrors, mockIdentify } from './fixtures/journey-helpers';

async function photo(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 480;
    const g = c.getContext('2d')!;
    g.fillStyle = '#2f7d3b'; g.fillRect(0, 0, 640, 480);
    g.fillStyle = '#e4b7c5'; g.beginPath(); g.arc(320, 240, 120, 0, 7); g.fill();
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

/** The same JPEG with an EXIF block whose only camera setting is ISO 100. */
function withIso100(jpeg: Buffer): Buffer {
  const tiff = Buffer.alloc(44);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);                // IFD0: one entry
  tiff.writeUInt16LE(0x8769, 10);          // ExifIFD pointer
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt32LE(0, 22);               // no next IFD
  tiff.writeUInt16LE(1, 26);               // ExifIFD: one entry
  tiff.writeUInt16LE(0x8827, 28);          // ISO
  tiff.writeUInt16LE(3, 30);
  tiff.writeUInt32LE(1, 32);
  tiff.writeUInt16LE(100, 36);
  tiff.writeUInt32LE(0, 40);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length + 2);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, body, jpeg.subarray(2)]);
}

async function start(page: Page, path: string): Promise<void> {
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ latitude: 19.4, longitude: -99.1 });
  await dismissConsent(page);
  await mockIdentify(page);
  await page.goto(path);
}

async function upload(page: Page, buffer: Buffer): Promise<void> {
  await page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer });
  await expect(page.locator('#obs2-card-v2')).toContainText('Dahlia coccinea', { timeout: 15_000 });
}

/** The species has a known range 812 km away from the observer. */
async function mockFarRange(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(/\/rest\/v1\/taxa\?/, (route) => {
    asked.push('taxa');
    const single = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const row = { id: '00000000-0000-4000-8000-00000000d4a1' };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(single ? row : [row]) });
  });
  await page.route(/\/rest\/v1\/rpc\/taxon_range_distance_km/, (route) => {
    asked.push('range');
    return route.fulfill({ contentType: 'application/json', body: '812' });
  });
  return asked;
}

test('a save sends observation_saved with nothing but the draft flag', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __events: unknown[]; posthog: unknown };
    w.__events = [];
    w.posthog = { capture: (name: string, props?: unknown) => w.__events.push([name, props ?? null]) };
  });
  await start(page, '/en/observe/');
  const errors = collectPageErrors(page);
  await upload(page, await photo(page));
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  const saved = await page.evaluate(() => (window as unknown as { __events: [string, unknown][] }).__events
    .filter(([name]) => name === 'observation_saved'));
  expect(saved).toEqual([['observation_saved', { draft: false }]]);
  expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
});

for (const { path, title, review, confirm } of [
  { path: '/en/observe/', title: '~810 km from the known range', review: 'Review', confirm: 'It is right, save it' },
  { path: '/es/observar/', title: 'A ~810 km del rango conocido', review: 'Revisar', confirm: 'Es correcto, guardar' },
]) {
  test(`${path}: far outside the known range it asks once; Review keeps the form`, async ({ page }) => {
    const asked = await mockFarRange(page);
    await start(page, path);
    await upload(page, await photo(page));

    await page.locator('#obs2-save-btn').click();
    const dialog = page.locator('#rastrum-confirm-dialog');
    await expect(dialog.locator('[data-cd-title]')).toHaveText(title);
    expect(asked).toEqual(['taxa', 'range']);
    await dialog.locator('[data-cd-cancel]').click();
    await expect(page.locator('#obs2-success')).toBeHidden();
    await expect(page.locator('#obs2-save-btn')).toBeEnabled();

    await page.locator('#obs2-save-btn').click();
    await expect(dialog.locator('[data-cd-confirm]')).toHaveText(confirm);
    await expect(dialog.locator('[data-cd-cancel]')).toHaveText(review);
    await dialog.locator('[data-cd-confirm]').click();
    await expect(page.locator('#obs2-success')).toBeVisible();
  });
}

test('a range lookup that hangs does not hold the save', async ({ page }) => {
  await page.route(/\/rest\/v1\/taxa\?/, async (route) => {
    await new Promise((r) => setTimeout(r, 8_000));
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: '00000000-0000-4000-8000-00000000d4a1' }) }).catch(() => {});
  });
  await page.route(/\/rest\/v1\/rpc\/taxon_range_distance_km/, (route) => route.fulfill({ contentType: 'application/json', body: '812' }));
  await start(page, '/en/observe/');
  await upload(page, await photo(page));
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#rastrum-confirm-dialog [data-cd-title]')).toBeHidden();
});

test('inside the known range nothing is asked', async ({ page }) => {
  await page.route(/\/rest\/v1\/taxa\?/, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: '00000000-0000-4000-8000-00000000d4a1' }) }));
  await page.route(/\/rest\/v1\/rpc\/taxon_range_distance_km/, (route) => route.fulfill({ contentType: 'application/json', body: '12' }));
  await start(page, '/en/observe/');
  await upload(page, await photo(page));
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  await expect(page.locator('#rastrum-confirm-dialog [data-cd-title]')).toBeHidden();
});

for (const { path, praise } of [
  { path: '/en/observe/', praise: 'Good light' },
  { path: '/es/observar/', praise: 'Buena luz' },
]) {
  test(`${path}: a photo with camera settings gets one line of praise, one without gets none`, async ({ page }) => {
    await start(page, path);
    const plain = await photo(page);
    await upload(page, withIso100(plain));
    await expect(page.locator('#obs2-photo-praise')).toHaveText(praise);
    await expect(page.locator('#obs2-photo-praise')).toBeVisible();

    await page.locator('#obs2-save-btn').click();
    await page.locator('#obs2-new-btn').click();
    await expect(page.locator('#obs2-photo-praise')).toBeHidden();
    await upload(page, plain);
    await expect(page.locator('#obs2-post-form')).toBeVisible();
    await expect(page.locator('#obs2-photo-praise')).toBeHidden();
  });
}

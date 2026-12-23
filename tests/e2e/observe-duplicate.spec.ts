/**
 * Observe tells a signed-in person when the photo they add is a near-repeat
 * of one they saved on this device in the last 7 days: one line, "Keep it"
 * or "Remove this photo", and nothing blocks saving. The earlier photo is
 * seeded into the device outbox; `identify` is mocked.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './fixtures/auth';
import { dismissConsent, mockIdentify } from './fixtures/journey-helpers';

const USER = 'e2e-user-00000000-0000-0000-0000-000000000001';

async function jpeg(page: Page, kind: 'flower' | 'stripes', quality = 0.9): Promise<Buffer> {
  const b64 = await page.evaluate(({ k, q }) => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 480;
    const g = c.getContext('2d')!;
    if (k === 'flower') {
      g.fillStyle = '#2f7d3b'; g.fillRect(0, 0, 640, 480);
      g.fillStyle = '#e4b7c5'; g.beginPath(); g.arc(320, 240, 120, 0, 7); g.fill();
    } else {
      for (let x = 0; x < 640; x += 40) { g.fillStyle = (x / 40) % 2 ? '#111' : '#eee'; g.fillRect(x, 0, 40, 480); }
    }
    return c.toDataURL('image/jpeg', q).split(',')[1];
  }, { k: kind, q: quality });
  return Buffer.from(b64, 'base64');
}

/** An observation saved yesterday by `owner`, with `photo` still on this device. */
async function seedEarlier(page: Page, photo: Buffer, owner = USER): Promise<void> {
  await page.evaluate(({ b64, owner }) => new Promise<void>((resolve, reject) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const at = new Date(Date.now() - 86_400_000).toISOString();
    const attempt = (left: number) => {
      const open = indexedDB.open('rastrum-v1');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const idb = open.result;
        if (!idb.objectStoreNames.contains('observations') || !idb.objectStoreNames.contains('mediaBlobs')) {
          idb.close();
          if (left === 0) return reject(new Error('stores never created'));
          return setTimeout(() => attempt(left - 1), 100);
        }
        const tx = idb.transaction(['observations', 'mediaBlobs'], 'readwrite');
        tx.objectStore('observations').put({
          id: 'earlier-obs', observer_kind: 'user', sync_status: 'synced', sync_attempts: 0,
          created_at: at, updated_at: at, data: { observerRef: { kind: 'user', id: owner } },
        });
        tx.objectStore('mediaBlobs').put({
          id: 'earlier-photo', observation_id: 'earlier-obs', mime_type: 'image/jpeg', uploaded: true,
          blob: new Blob([bytes], { type: 'image/jpeg' }), created_at: at,
        });
        tx.oncomplete = () => { idb.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    };
    attempt(50);
  }), { b64: photo.toString('base64'), owner });
}

async function start(page: Page, path = '/en/observe/'): Promise<void> {
  await dismissConsent(page);
  await mockIdentify(page);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
}

const add = (page: Page, buffer: Buffer) =>
  page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer });

test('a repeat of a photo saved yesterday gets one line; "Keep it" dismisses it and saving goes on', async ({ authedPage: page }) => {
  await start(page);
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower);
  await add(page, flower);
  const line = page.locator('#obs2-dup');
  await expect(line).toBeVisible({ timeout: 15_000 });
  await expect(line).toContainText('You saved a similar photo on');
  await line.getByRole('button', { name: 'Keep it' }).click();
  await expect(line).toBeHidden();
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
});

test('"Quitar esta foto" starts over without it', async ({ authedPage: page }) => {
  await start(page, '/es/observar/');
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower);
  await add(page, flower);
  const line = page.locator('#obs2-dup');
  await expect(line).toContainText('Guardaste una foto parecida el', { timeout: 15_000 });
  await Promise.all([page.waitForEvent('load'), line.getByRole('button', { name: 'Quitar esta foto' }).click()]);
  await expect(page.locator('#dz-default')).toBeVisible();
  await expect(page.locator('#obs2-dup')).toBeHidden();
});

test('a different photo gets no line', async ({ authedPage: page }) => {
  await start(page);
  await seedEarlier(page, await jpeg(page, 'flower'));
  await add(page, await jpeg(page, 'stripes'));
  await expect(page.locator('#obs2-card-v2')).toContainText('Dahlia coccinea', { timeout: 15_000 });
  await page.waitForTimeout(1_500);
  await expect(page.locator('#obs2-dup')).toBeHidden();
});

test("another person's photo on a shared device is not compared", async ({ authedPage: page }) => {
  await start(page);
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower, 'someone-else');
  await add(page, flower);
  await expect(page.locator('#obs2-card-v2')).toContainText('Dahlia coccinea', { timeout: 15_000 });
  await page.waitForTimeout(1_500);
  await expect(page.locator('#obs2-dup')).toBeHidden();
});

test('the same picture saved at another JPEG quality still counts as a repeat', async ({ authedPage: page }) => {
  await start(page);
  await seedEarlier(page, await jpeg(page, 'flower', 0.5));
  await add(page, await jpeg(page, 'flower', 0.95));
  await expect(page.locator('#obs2-dup')).toBeVisible({ timeout: 15_000 });
});

test('a name typed by the person also asks first', async ({ authedPage: page }) => {
  await start(page);
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower);
  await add(page, flower);
  const line = page.locator('#obs2-dup');
  await expect(line).toBeVisible({ timeout: 15_000 });
  await page.locator('#obs2-card-v2 [data-card-action="other"]').click();
  await page.locator('#obs2-taxon-input').fill('Dahlia pinnata');
  await line.getByRole('button', { name: 'Remove this photo' }).click();
  await expect(page.locator('#rastrum-confirm-dialog [data-cd-title]')).toHaveText('Remove this photo?');
});

test('removing it after typing notes asks first; "Go back" keeps everything', async ({ authedPage: page }) => {
  await start(page);
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower);
  await add(page, flower);
  const line = page.locator('#obs2-dup');
  await expect(line).toBeVisible({ timeout: 15_000 });
  await page.locator('#obs2-notes').fill('Two flowers by the path');
  await line.getByRole('button', { name: 'Remove this photo' }).click();
  const dialog = page.locator('#rastrum-confirm-dialog');
  await expect(dialog.locator('[data-cd-title]')).toHaveText('Remove this photo?');
  await dialog.locator('[data-cd-cancel]').click();
  await expect(page.locator('#obs2-notes')).toHaveValue('Two flowers by the path');
  await expect(line).toBeVisible();
});

// The race itself (a running pipeline saving back between the clear and the
// reload) is pinned by tests/unit/pipeline-discard.test.ts; this is the
// end-to-end path around it.
test('removed while identify is still running, a later visit offers no resume', async ({ authedPage: page }) => {
  await dismissConsent(page);
  await page.route('**/functions/v1/identify', async (route) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    await new Promise((r) => setTimeout(r, 4_000));
    await route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ scientific_name: 'Dahlia coccinea', confidence: 0.9, source: 'plantnet' }) }).catch(() => {});
  });
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  const flower = await jpeg(page, 'flower');
  await seedEarlier(page, flower);
  await add(page, flower);
  const line = page.locator('#obs2-dup');
  await expect(line).toBeVisible({ timeout: 15_000 });
  await Promise.all([page.waitForEvent('load'), line.getByRole('button', { name: 'Remove this photo' }).click()]);
  await page.waitForTimeout(5_000);
  await page.reload();
  await expect(page.locator('#dz-default')).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page.locator('#obs2-resume-banner')).toBeHidden();
});

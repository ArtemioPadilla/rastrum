import { test, expect, type Page } from '@playwright/test';

// Observe: when the observation can't be written to this device (storage
// full), the form stays filled in and says so plainly, without the
// browser's error text. Hermetic: offline, no identifier runs (the audio
// file has no model cached), as in observe-location.spec.ts.

async function dropAudioFile(page: Page) {
  await page.evaluate(() => {
    const file = new File([new Uint8Array(2048)], 'call.webm', { type: 'audio/webm' });
    document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
  });
}

for (const [path, sentence] of [
  ['/en/observe/', 'out of storage space'],
  ['/es/observar/', 'no tiene espacio'],
] as const) {
  test(`${path}: a full device keeps the form and says why`, async ({ page }) => {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await dropAudioFile(page);
    await page.locator('#obs2-audio-skip-continue').click({ timeout: 15_000 });
    await expect(page.locator('#obs2-post-form')).toBeVisible();
    await page.locator('#obs2-notes').fill('Two calls at dusk');

    await page.context().setOffline(true);
    // From here every IndexedDB write fails the way a full disk does.
    await page.evaluate(() => {
      const fail = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
      IDBObjectStore.prototype.put = fail as never;
      IDBObjectStore.prototype.add = fail as never;
    });
    await page.locator('#obs2-save-btn').click();

    const err = page.locator('#obs2-error');
    await expect(err).toBeVisible();
    await expect(err).toContainText(sentence);
    await expect(err).not.toContainText('quota has been exceeded');
    await expect(page.locator('#obs2-success')).toBeHidden();
    await expect(page.locator('#obs2-notes')).toHaveValue('Two calls at dusk');
    await expect(page.locator('#obs2-save-btn')).toBeEnabled();
  });
}

// An observation kept on this device whose storage can't be read is not
// "not on this device" (which reads as lost); and a stored sync error is
// shown as what it means, not as the server's text.
test('local observation: unreadable device storage is a load error, not "not found"', async ({ page }) => {
  await page.addInitScript(() => {
    indexedDB.open = (() => { throw new DOMException('Internal error opening backing store', 'UnknownError'); }) as never;
  });
  await page.goto('/en/profile/observations/local/?id=00000000-0000-4000-8000-000000000001');
  await expect(page.locator('#local-obs-load-error')).toBeVisible();
  await expect(page.locator('#local-obs-not-found')).toBeHidden();
  await expect(page.locator('body')).not.toContainText('backing store');
});

test('local observation: a stored sync error is said plainly', async ({ page }) => {
  const ID = '00000000-0000-4000-8000-000000000002';
  await page.goto('/en/profile/observations/local/');
  // The app creates the database (Dexie, with its stores). Opening it here
  // first would create an empty one, whose missing store threw inside
  // onsuccess and left this setup hanging: wait for the app's database.
  await page.waitForFunction(async () => (await indexedDB.databases()).some((d) => d.name === 'rastrum-v1'));
  await page.evaluate((id) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('rastrum-v1');
    open.onsuccess = () => {
      let tx: IDBTransaction;
      try { tx = open.result.transaction('observations', 'readwrite'); } catch (e) { open.result.close(); reject(e); return; }
      tx.objectStore('observations').put({
        id, observer_kind: 'user', sync_status: 'error', sync_attempts: 2,
        sync_error: 'permission denied for relation secret_table',
        created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z',
        data: { id, createdAt: '2026-05-01T00:00:00Z', identification: { scientificName: '' }, location: { lat: 19, lng: -99 }, notes: null },
      });
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  }), ID);
  await page.goto(`/en/profile/observations/local/?id=${ID}`);
  await expect(page.locator('#local-obs-error')).toContainText("hasn't uploaded yet");
  await expect(page.locator('body')).not.toContainText('secret_table');
});

// The save's success message comes from a module loaded on demand. If it
// cannot be fetched (offline before it was cached), the save still says so.
test('a save confirms itself even when its success module cannot load', async ({ page }) => {
  await page.route(/observe-after-save[^/]*\.js/, (route) => route.abort());
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  await dropAudioFile(page);
  await page.locator('#obs2-audio-skip-continue').click({ timeout: 15_000 });
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  await expect(page.locator('#obs2-success-link')).toContainText(/without a place|Observation saved/);
});

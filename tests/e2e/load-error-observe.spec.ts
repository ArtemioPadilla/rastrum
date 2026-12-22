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

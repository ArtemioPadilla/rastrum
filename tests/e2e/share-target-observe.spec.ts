/**
 * Sharing photos to Rastrum from another app: the OS POSTs them to
 * /share-target, the service worker keeps them and opens Observe, and the
 * photos are in the form, in the sharer's language, online or offline,
 * signed out. A reload before saving offers them again (Add / Discard); the
 * stash is cleared once the observation is saved. Serves the local build on
 * its own port and registers
 * the worker itself (see fixtures/dist-server.ts).
 */
import { test, expect, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dismissConsent, collectPageErrors } from './fixtures/journey-helpers';
import { serveDist, installWorker } from './fixtures/dist-server';

test.skip(!!(process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL), 'serves the local build');

const CACHE = 'rastrum-share-target-v1';

async function jpeg(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 240;
    c.getContext('2d')!.fillRect(0, 0, 320, 240);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

/** Does what the OS share sheet does: a multipart POST to /share-target. */
async function shareFromAnotherApp(page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>, landing: RegExp) {
  await page.evaluate(() => {
    const f = document.createElement('form');
    f.id = 'os-share'; f.method = 'post'; f.enctype = 'multipart/form-data'; f.action = '/share-target';
    f.innerHTML = '<input type="file" name="image" multiple id="os-share-files"><input name="title" value="From the gallery">';
    document.body.append(f);
  });
  await page.setInputFiles('#os-share-files', files);
  await Promise.all([
    page.waitForURL(landing),
    page.evaluate(() => (document.getElementById('os-share') as HTMLFormElement).submit()),
  ]);
}

const stashSize = (page: Page) => page.evaluate(async (name) => (await (await caches.open(name)).keys()).length, CACHE);

test.beforeEach(() => { expect(existsSync(join(process.cwd(), 'dist', 'sw.js'))).toBe(true); });

test.describe('English', () => {
  test.use({ locale: 'en-US' });

  test('two shared photos open in Observe, and a reload offers them again', async ({ page, context }) => {
    const site = await serveDist();
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    const errors = collectPageErrors(page);
    try {
      await page.goto(`${site.origin}/en/`);
      await installWorker(page);
      const photo = await jpeg(page);
      await shareFromAnotherApp(page, [
        { name: 'flor.jpg', mimeType: 'image/jpeg', buffer: photo },
        { name: 'hoja.jpg', mimeType: 'image/jpeg', buffer: photo },
      ], /\/en\/observe\/$/);
      await expect(page.locator('#dz-previews img')).toHaveCount(2);
      await expect(page.locator('#dz-previews img[alt="flor.jpg"]')).toBeVisible();
      expect(await stashSize(page)).toBe(3);

      // Not saved: a reload offers them again instead of adding them by itself.
      await page.reload();
      await expect(page.locator('#obs2-handoff-waiting')).toBeVisible();
      // One offer for one share: not also the resume banner, whose copy lost the files.
      await expect(page.locator('#obs2-resume-banner')).toBeHidden();
      await expect(page.locator('#dz-previews img')).toHaveCount(0);
      await page.locator('#obs2-handoff-waiting [data-handoff="add"]').click();
      await expect(page.locator('#dz-previews img')).toHaveCount(2);
      expect(errors).toEqual([]);
    } finally {
      await site.close();
    }
  });

  test('chat\'s "Save as observation": the photo is in the form and the species is offered, not taken', async ({ page, context }) => {
    const site = await serveDist();
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    try {
      await page.goto(`${site.origin}/en/chat/`);
      const photo = (await jpeg(page)).toString('base64');
      // What handOffToObserve leaves behind before it navigates.
      await page.evaluate(async ([name, b64]) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const cache = await caches.open(name);
        await cache.put('/share-target-stash/0', new Response(new Blob([bytes], { type: 'image/jpeg' }), {
          headers: { 'Content-Type': 'image/jpeg', 'X-Rastrum-File-Name': 'chat-photo.jpeg' },
        }));
        await cache.put('/share-target-stash/meta', new Response(JSON.stringify({ v: 1, at: Date.now(), n: 1 })));
      }, [CACHE, photo] as const);
      await page.goto(`${site.origin}/en/observe/?species=Puma%20concolor&name=Puma`);
      await expect(page.locator('#dz-previews img[alt="chat-photo.jpeg"]')).toBeVisible();
      await expect(page.locator('#obs2-suggested-banner')).toContainText('Puma');
      await expect(page.locator('#obs2-taxon-input')).not.toHaveValue('Puma concolor');
    } finally {
      await site.close();
    }
  });

  test('a stash left from another day is dropped, not put in the form', async ({ page, context }) => {
    const site = await serveDist();
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    try {
      await page.goto(`${site.origin}/en/`);
      await installWorker(page);
      await page.evaluate(async (name) => {
        const cache = await caches.open(name);
        await cache.put('/share-target-stash/0', new Response(new Blob(['x'], { type: 'image/jpeg' }), { headers: { 'Content-Type': 'image/jpeg' } }));
        await cache.put('/share-target-stash/meta', new Response(JSON.stringify({ v: 1, at: Date.now() - 2 * 86_400_000, n: 1 })));
      }, CACHE);
      await page.goto(`${site.origin}/en/observe/`);
      await expect.poll(() => stashSize(page)).toBe(0);
      await expect(page.locator('#dz-previews img')).toHaveCount(0);
    } finally {
      await site.close();
    }
  });

  test('a file shared by an older service worker still reaches Observe', async ({ page, context }) => {
    const site = await serveDist();
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    try {
      await page.goto(`${site.origin}/en/`);
      await installWorker(page);
      const photo = (await jpeg(page)).toString('base64');
      await page.evaluate(async ([name, b64]) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const cache = await caches.open(name);
        await cache.put('/share-target-stash', new Response(new Blob([bytes], { type: 'image/jpeg' }), {
          headers: { 'Content-Type': 'image/jpeg', 'X-Rastrum-Share-Meta': JSON.stringify({ filename: 'viejo.jpg' }) },
        }));
      }, [CACHE, photo] as const);
      await page.goto(`${site.origin}/share-target/`);
      await page.waitForURL(/\/en\/observe\/$/);
      await expect(page.locator('#dz-previews img[alt="viejo.jpg"]')).toBeVisible();
    } finally {
      await site.close();
    }
  });
});

test.describe('Spanish', () => {
  test.use({ locale: 'es-MX' });

  test('offline: a shared photo opens in Observar, an unusable file is named, and saving clears the stash', async ({ page, context }) => {
    const site = await serveDist();
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    const errors = collectPageErrors(page);
    try {
      await page.goto(`${site.origin}/es/`);
      await installWorker(page);
      // Precache: the worker fetched the field screens on install.
      await page.goto(`${site.origin}/es/observar/`);
      await page.goto(`${site.origin}/es/`);
    } finally {
      await site.close();
    }
    await context.setOffline(true);

    await shareFromAnotherApp(page, [
      { name: 'campo.jpg', mimeType: 'image/jpeg', buffer: await jpeg(page) },
      { name: 'notas.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
    ], /\/es\/observar\/$/);
    await expect(page.locator('#dz-previews img[alt="campo.jpg"]')).toBeVisible();
    await expect(page.locator('#obs2-handoff-unusable')).toHaveText('Rastrum no puede usar notas.pdf: acepta fotos, sonidos y videos.');
    expect(await stashSize(page)).toBe(3);

    await expect(page.locator('#obs2-no-runners-offline')).toBeVisible();
    await page.locator('#obs2-no-runners-continue').click();
    await page.locator('#obs2-save-btn').click();
    await expect(page.locator('#obs2-success')).toBeVisible();
    await expect.poll(() => stashSize(page)).toBe(0);
    expect(errors).toEqual([]);
  });
});

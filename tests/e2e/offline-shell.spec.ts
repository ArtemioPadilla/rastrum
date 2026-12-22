/**
 * The field promise: after one visit to the home page, the observe form opens
 * with no connection, takes a photo and saves it on the phone. Also after an
 * update of the site.
 *
 * The site registers its service worker only on public hosts, so this spec
 * serves dist/ on its own port, registers the worker itself, and goes offline
 * for real: it closes the server.
 */
import { test, expect, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import type { AddressInfo } from 'node:net';
import { dismissConsent, collectPageErrors } from './fixtures/journey-helpers';

const DIST = join(process.cwd(), 'dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
};

test.skip(!!(process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL), 'serves the local build');

async function serveDist() {
  let version = 'one';
  const server: Server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
    const file = join(DIST, path.endsWith('/') ? `${path}index.html` : path);
    try {
      let body: Buffer | string = await readFile(file);
      if (path === '/sw.js') body = body.toString('utf8').replace(/^const VERSION = .*$/m, `const VERSION = 'rastrum-shell-${version}';`);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const close = () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close, setVersion: (v: string) => { version = v; } };
}

async function installWorker(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    }
  });
}

async function photo(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 240;
    c.getContext('2d')!.fillRect(0, 0, 320, 240);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

for (const update of [false, true]) {
  test(`observe form opens and saves with no connection${update ? ' after a site update' : ', visited or not'}`, async ({ page, context }) => {
    expect(existsSync(join(DIST, 'sw.js'))).toBe(true);
    const site = await serveDist();
    // Nothing outside the local build may be reached.
    await context.route((url) => url.origin !== site.origin, (route) => route.abort());
    await dismissConsent(page);
    const errors = collectPageErrors(page);
    try {
      await page.goto(`${site.origin}/es/`);
      await installWorker(page);
      if (update) {
        site.setVersion('two');
        await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update(); });
        await expect.poll(() => page.evaluate(() => caches.keys())).toContain('rastrum-shell-two');
        await expect.poll(() => page.evaluate(() => caches.keys())).not.toContain('rastrum-shell-one');
      }
    } finally {
      await site.close();
    }
    await context.setOffline(true);

    await page.goto(`${site.origin}/es/observar/`);
    await expect(page.locator('h1').first()).toBeVisible();
    // Styles are there: the hidden file input is visually clipped, not a raw control.
    expect(await page.locator('#dz-gallery-input').evaluate((el) => getComputedStyle(el).position)).toBe('absolute');

    await page.setInputFiles('#dz-gallery-input', { name: 'campo.jpg', mimeType: 'image/jpeg', buffer: await photo(page) });
    await expect(page.locator('#obs2-no-runners-offline')).toBeVisible();
    await page.locator('#obs2-no-runners-continue').click();
    await page.locator('#obs2-save-btn').click();
    await expect(page.locator('#obs2-success')).toBeVisible();

    const saved = await page.evaluate(() => new Promise<number>((resolve, reject) => {
      const req = indexedDB.open('rastrum-v1');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const count = req.result.transaction('mediaBlobs').objectStore('mediaBlobs').count();
        count.onsuccess = () => { resolve(count.result); req.result.close(); };
      };
    }));
    expect(saved).toBe(1);
    expect(errors).toEqual([]);
  });
}

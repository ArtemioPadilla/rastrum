/**
 * Offline, a page this device has never opened gets the offline page under
 * the address that was asked for (not the home page): it says the page needs
 * a connection, what works now, highlights nothing in the bottom bar, does
 * not light the report button's badge, and reloads when the connection
 * returns. Runs the real service worker against the local build
 * (fixtures/dist-server.ts), in Spanish and English, on desktop and phone.
 */
import { test, expect, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dismissConsent, collectPageErrors } from './fixtures/journey-helpers';
import { serveDist, installWorker } from './fixtures/dist-server';

test.skip(!!(process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL), 'serves the local build');

const COPY = {
  es: { home: '/es/', title: 'Esta página necesita conexión', retry: 'Reintentar', pages: ['/es/explorar/mapa/', '/es/explorar/especies/'] },
  en: { home: '/en/', title: 'This page needs a connection', retry: 'Try again', pages: ['/en/explore/map/', '/en/explore/species/'] },
} as const;

async function precached(page: Page, lang: 'es' | 'en') {
  const path = lang === 'es' ? '/es/sin-conexion/' : '/en/offline/';
  await expect.poll(() => page.evaluate(async (p) => !!(await caches.match(p)), path), { timeout: 15_000 }).toBe(true);
}

for (const lang of ['es', 'en'] as const) {
  test.describe(lang === 'es' ? 'Español' : 'English', () => {
    test.use({ locale: lang === 'es' ? 'es-MX' : 'en-US' });

    test('a page never opened here says it needs a connection, under its own address, and comes back online', async ({ page, context }) => {
      expect(existsSync(join(process.cwd(), 'dist', 'sw.js'))).toBe(true);
      const c = COPY[lang];
      const site = await serveDist();
      await context.route((url) => url.origin !== site.origin, (route) => route.abort());
      await dismissConsent(page);
      const errors = collectPageErrors(page);
      try {
        await page.goto(`${site.origin}${c.home}`);
        await installWorker(page);
        await precached(page, lang);

        await context.setOffline(true);
        for (const path of [...c.pages, '/share/obs/?id=00000000-0000-4000-8000-000000000001']) {
          const res = await page.goto(`${site.origin}${path}`);
          expect(res?.status(), path).toBe(503);
          expect(new URL(page.url()).pathname + new URL(page.url()).search, path).toBe(path);
          await expect(page.locator('h1').first(), path).toHaveText(c.title);
          await expect(page.getByRole('button', { name: c.retry })).toBeVisible();
          // What works now: Observe, and the home page opened before.
          await expect(page.locator('#offline-view a[href$="/observe/"], #offline-view a[href$="/observar/"]').first()).toBeVisible();
          await expect(page.locator('#offline-opened-list a[href="' + c.home + '"]')).toBeVisible();
          // Nothing in the bottom bar is marked as the current page.
          // (The sign-in link is always green; it is not a "you are here" mark.)
          expect(await page.locator('#mobile-bottom-bar a.text-emerald-700:not([href*="/sign-in/"]):not([href*="/ingresar/"])').count(), path).toBe(0);
          // Links built for the offline page's own address point to this page.
          expect(await page.locator('a[href^="/en/offline/"], a[href^="/es/sin-conexion/"]').count(), path).toBe(0);
          // The failed requests do not light the report button's badge.
          await expect(page.locator('#report-fab-badge')).toBeHidden();
        }

        // The language switch on the map's offline page goes to the map in the other language.
        const other = lang === 'es' ? '/en/explore/map/' : '/es/explorar/mapa/';
        await page.goto(`${site.origin}${c.pages[0]}`);
        expect(await page.locator(`a[href="${other}"]`).count()).toBeGreaterThan(0);

        // A page that is here (home) still loads offline; its failed reads
        // (recent observations and the like) do not light the badge either.
        await page.goto(`${site.origin}${c.home}`);
        await expect.poll(() => page.evaluate(() => (window as unknown as { __rastrum_diag?: { network: unknown[] } }).__rastrum_diag?.network.length ?? 0)).toBeGreaterThan(0);
        await expect(page.locator('#report-fab-badge')).toBeHidden();
        await page.goto(`${site.origin}${c.pages[0]}`);

        // Back online: the page reloads by itself into the real one.
        await context.setOffline(false);
        await expect(page.locator('h1').first()).not.toHaveText(c.title, { timeout: 15_000 });
        expect(errors).toEqual([]);
      } finally {
        await site.close();
      }
    });
  });
}

test('the badge still counts a real failure while online', async ({ page }) => {
  await dismissConsent(page);
  await page.goto('/en/');
  await page.evaluate(() => fetch('/__no_such_endpoint__.json').catch(() => {}));
  await expect(page.locator('#report-fab-badge')).toBeVisible();
});

test('online, a module that fails to load still counts (a stale chunk is the app, not the network)', async ({ page }) => {
  await dismissConsent(page);
  await page.goto('/en/');
  await page.evaluate(() => { void Promise.reject(new TypeError('Failed to fetch dynamically imported module: /_astro/gone.js')); });
  await expect(page.locator('#report-fab-badge')).toBeVisible();
});

/** An answer from a host the worker never serves from its cache: proof the network is up. */
async function networkAnswers(page: Page) {
  await page.route('https://e2e.supabase.co/**', (r) => r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '[]' }));
}
const answer = (page: Page) => page.evaluate(async () => { await fetch('https://e2e.supabase.co/rest/v1/ping'); });
const tune = (page: Page, quietMs: number) => page.evaluate((q) => {
  const d = (window as unknown as { __rastrum_diag: { lastAnswerAt: number; quietMs: number } }).__rastrum_diag;
  d.lastAnswerAt = 0;
  d.quietMs = q;
}, quietMs);

test('online, one request with no answer among answered ones counts (a broken function, a CORS error)', async ({ page }) => {
  await dismissConsent(page);
  await networkAnswers(page);
  await page.goto('/en/');
  await page.route('**/__broken__.json', (r) => r.abort('failed'));
  await answer(page);
  await page.evaluate(async () => { await fetch('/__broken__.json').catch(() => {}); });
  await expect(page.locator('#report-fab-badge')).toBeVisible();
});

test('no request answered (a phone on Wi-Fi with no data) is the connection; when data returns the old failures stay out', async ({ page }) => {
  await dismissConsent(page);
  // The page's own reads would be answers too: hold them, so only this test's answers count.
  await page.route(/reppvlqejgoqvitturxp\.supabase\.co/, () => { /* no answer */ });
  await networkAnswers(page);
  await page.goto('/en/');
  await page.route('**/__nowhere__/**', (r) => r.abort('internetdisconnected'));
  await tune(page, 300);
  await page.evaluate(async () => { for (let i = 0; i < 3; i++) await fetch(`/__nowhere__/${i}.json`).catch(() => {}); });
  await expect(page.locator('#report-fab-badge')).toBeHidden();
  await page.waitForTimeout(500);
  await answer(page);
  await expect(page.locator('#report-fab-badge')).toBeHidden();
  // A failure just before an answer was the app, not the connection.
  await page.evaluate(async () => { await fetch('/__nowhere__/late.json').catch(() => {}); });
  await answer(page);
  await expect(page.locator('#report-fab-badge')).toBeVisible();
});

test('offline, a real script error still counts', async ({ page, context }) => {
  await dismissConsent(page);
  await page.goto('/en/');
  await context.setOffline(true);
  await page.evaluate(() => { setTimeout(() => { throw new TypeError("Cannot read properties of undefined (reading 'id')"); }, 0); });
  await expect(page.locator('#report-fab-badge')).toBeVisible();
  await context.setOffline(false);
});

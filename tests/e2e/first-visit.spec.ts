/**
 * What someone sees the first time they open Rastrum, before accepting or
 * dismissing anything: the notice must not cover the navigation or cut its
 * own text, and every promise on the home page must lead somewhere.
 */
import { test, expect } from '@playwright/test';

test.describe('first visit on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const path of ['/es/', '/en/', '/es/observar/']) {
    test(`${path} shows one notice, above the bottom bar`, async ({ page }) => {
      await page.goto(path);
      const banner = page.locator('#rastrum-consent-banner');
      await expect(banner).toBeVisible();
      const bar = (await page.locator('#mobile-bottom-bar').boundingBox())!;
      const box = (await banner.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 1);
      expect(box.height).toBeLessThanOrEqual(110);

      const text = (await banner.locator('p').boundingBox())!;
      expect(text.y).toBeGreaterThanOrEqual(box.y);
      expect(text.y + text.height).toBeLessThanOrEqual(box.y + box.height);
      await expect(page.locator('#install-discovery-hint')).toBeHidden();

      // The form is too short to scroll, so there the notice stays open.
      if (path.includes('observar')) return;
      const main = page.locator('main section > div > a').filter({ hasText: /observación|observation/ }).first();
      const cta = (await main.boundingBox())!;
      expect(cta.y + cta.height).toBeLessThanOrEqual(box.y);

      await page.mouse.wheel(0, 900);
      const pill = page.locator('#rastrum-consent-toast');
      await expect(pill).toBeVisible();
      const p = (await pill.boundingBox())!;
      expect(p.y + p.height).toBeLessThanOrEqual(bar.y);
    });
  }

  test('the install hint waits until the notice is answered', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('rastrum.obs.firstSyncedAt', '2026-01-01T00:00:00Z'));
    await page.goto('/es/');
    const hint = page.locator('#install-discovery-hint');
    await expect(page.locator('#rastrum-consent-banner')).toBeVisible();
    await expect(hint).toBeHidden();
    await page.locator('#rastrum-consent-decline').click();
    await expect(hint).toBeVisible();
  });
});

for (const lang of ['en', 'es'] as const) {
  test(`every card on the ${lang} home page links to a page that exists`, async ({ page, request }) => {
    await page.goto(`/${lang}/`);
    const links = await page.locator('main ul a').evaluateAll((as) => as.map((a) => a.getAttribute('href')!));
    expect(links.length).toBeGreaterThanOrEqual(6);
    for (const href of links.filter((h) => h.startsWith('/'))) {
      expect((await request.get(href)).status(), href).toBe(200);
      const hash = href.split('#')[1];
      if (hash) expect(await (await request.get(href)).text()).toContain(`id="${hash}"`);
    }
  });
}

test('a missing page answers in the language of its address', async ({ page }) => {
  await page.goto('/es/no-existe/');
  await expect(page.locator('h1:visible')).toHaveText('Esta página no está aquí');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page).toHaveTitle(/Esta página no está aquí/);
  await expect(page.locator('[data-not-found="es"] a').first()).toHaveAttribute('href', '/es/');

  await page.goto('/en/nope/');
  await expect(page.locator('h1:visible')).toHaveText("This page isn't here");
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

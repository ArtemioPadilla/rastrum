import { test, expect } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// The Rastrum mark is inlined (RastrumLogo.astro) instead of <img src>. It
// must stay decorative next to the visible "Rastrum" text, be the only name
// on the root language picker, keep that page's 80px + 1rem spacing (the
// page's own scoped CSS cannot reach the component), and never fetch the
// public SVG. Console errors from its path data are caught by smoke.spec.ts.

for (const [lang, path] of [['en', '/en/'], ['es', '/es/']] as const) {
  test(`chrome logos are inline and decorative (${lang})`, async ({ page }) => {
    const logoRequests: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/rastrum-logo.svg')) logoRequests.push(r.url()); });
    await dismissConsent(page);
    await page.goto(path);

    const header = page.locator('header a[href$="/"] svg[viewBox="0 0 100 100"]').first();
    await expect(header).toBeVisible();
    await expect(header).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('footer svg[viewBox="0 0 100 100"]').first()).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#mobile-drawer svg[viewBox="0 0 100 100"]')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('header, footer, #mobile-drawer').locator('img[src*="rastrum-logo"]')).toHaveCount(0);
    expect(logoRequests).toEqual([]);
  });
}

test.describe('root language picker without JS', () => {
  test.use({ javaScriptEnabled: false });

  test('logo is the named image and keeps its spacing', async ({ page }) => {
    await page.goto('/');
    const logo = page.getByRole('img', { name: 'Rastrum' });
    await expect(logo).toBeVisible();
    const box = await logo.boundingBox();
    expect(box).toMatchObject({ width: 80, height: 80 });
    const h1 = await page.locator('h1').boundingBox();
    // 1rem margin below the logo, as with the old <img>.
    expect(h1!.y - (box!.y + box!.height)).toBeGreaterThanOrEqual(16);
  });
});

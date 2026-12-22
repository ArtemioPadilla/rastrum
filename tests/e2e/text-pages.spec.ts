import { test, expect } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// `.prose` had no styles behind it for months: headings, lists and links on
// every text page looked like body text, and nothing failed.
for (const path of ['/es/privacidad/', '/en/docs/mcp/', '/es/preguntas-frecuentes/']) {
  test(`${path} looks like a document and fits a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await dismissConsent(page);
    await page.goto(path);
    const px = (selector: string, prop: string) =>
      page.locator(selector).first().evaluate((el, p) => parseFloat(getComputedStyle(el).getPropertyValue(p)), prop);
    const body = await px('.prose p', 'font-size');
    expect(await px('.prose h1', 'font-size')).toBeGreaterThan(body * 1.5);
    expect(await px('.prose h2', 'font-size')).toBeGreaterThan(body);
    expect(await px('.prose h2', 'margin-top')).toBeGreaterThan(20);
    await expect(page.locator('.prose h1')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('lists show their markers, and a utility class still wins', async ({ page }) => {
  await page.goto('/es/privacidad/');
  await expect(page.locator('.prose ul').first()).toHaveCSS('list-style-type', 'disc');
  await expect(page.locator('.prose ol').first()).toHaveCSS('list-style-type', 'decimal');
  await expect(page.locator('.prose p.text-sm').first()).toHaveCSS('font-size', '14px');
});

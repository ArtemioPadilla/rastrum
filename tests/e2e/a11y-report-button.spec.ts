import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { dismissConsent } from './fixtures/journey-helpers';

// WCAG 2.5.3 Label in Name: the floating "Report an issue" button shows an
// error-count badge once console errors or failed requests are captured.
// axe 4.14's label-content-name-mismatch flagged it (#1227 CI) because the
// visible count was not part of the accessible name. The count now goes
// into the aria-label, in both languages.

for (const { path, base } of [
  { path: '/en/', base: 'Report an issue' },
  { path: '/es/', base: 'Reportar un problema' },
]) {
  test(`report button keeps its badge count in the accessible name (${path})`, async ({ page }) => {
    // The consent banner's region would otherwise intercept the click below.
    await dismissConsent(page);
    await page.goto(path);
    const btn = page.locator('#report-issue-btn');
    // Not asserting the bare label here: a failed background request during
    // load can already have raised the badge.
    await expect(btn).toHaveAttribute('aria-label', new RegExp(`^${base}`));

    // The page's capture hook wraps console.error and refreshes the badge.
    await page.evaluate(() => { console.error('e2e: simulated error 1'); console.error('e2e: simulated error 2'); });
    const badge = page.locator('#report-fab-badge');
    await expect(badge).toBeVisible();
    const count = (await badge.textContent())?.trim() ?? '';
    expect(count).toMatch(/^\d+\+?$/);
    await expect(btn).toHaveAttribute('aria-label', new RegExp(`^${base} .*${count.replace('+', '\\+')}`));

    const results = await new AxeBuilder({ page })
      .include('#report-issue-btn')
      .withRules(['label-content-name-mismatch', 'aria-prohibited-attr'])
      .analyze();
    expect(results.violations).toEqual([]);

    // Opening the panel clears the badge; the label must drop the count too.
    await btn.click();
    await expect(badge).toBeHidden();
    await expect(btn).toHaveAttribute('aria-label', base);
  });
}

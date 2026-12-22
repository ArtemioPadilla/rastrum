import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// Every WCAG A/AA rule, contrast included, on the pages a visitor sees
// first, in light and dark. Only serious and critical violations fail;
// moderate ones are logged.
const FAIL_IMPACTS = new Set(['serious', 'critical']);

const PAGES = [
  '/en/',
  '/es/',
  '/en/docs/',
  '/es/docs/',
  '/en/docs/vision/',
  '/en/observe/',
  '/es/explorar/',
  '/es/explorar/recientes/',
  '/es/explorar/especies/',
  '/es/comunidad/observadores/',
  '/es/ingresar/',
  '/es/acerca/',
  '/es/privacidad/',
];

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`a11y (${scheme})`, () => {
    test.use({ colorScheme: scheme });
    for (const path of PAGES) {
      test(path, async ({ page }) => {
        await page.addInitScript((theme) => localStorage.setItem('theme', theme), scheme);
        await page.goto(path);
        await page.waitForLoadState('domcontentloaded');
        await expect(page.locator('html')).toHaveClass(scheme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

        const { violations } = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();

        const summary = violations.map((v) =>
          `${v.impact} ${v.id}: ${v.nodes.slice(0, 5).map((n) => n.target.join(' ')).join(' | ')}`);
        const failing = summary.filter((_, i) => FAIL_IMPACTS.has(violations[i].impact ?? ''));
        // eslint-disable-next-line no-console
        if (summary.length > failing.length) console.log(`[a11y] ${path}:\n  ${summary.join('\n  ')}`);
        expect(failing).toEqual([]);
      });
    }
  });
}

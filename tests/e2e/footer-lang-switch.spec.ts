import { test, expect } from '@playwright/test';

// Footer EN/ES switch: each button links to that language's URL of the
// current page. Regression: on ES pages the "ES" button linked to the EN
// URL, so both buttons pointed at the English page.
const PAIRS: [en: string, es: string][] = [
  ['/en/about/', '/es/acerca/'],
  ['/en/docs/surprises/', '/es/docs/sorpresas/'],
  ['/en/species/trogon-elegans/', '/es/especies/trogon-elegans/'],
];

for (const [en, es] of PAIRS) {
  for (const page of [en, es]) {
    test(`footer language switch on ${page}`, async ({ page: p }) => {
      await p.goto(page);
      const footer = p.locator('footer');
      await expect(footer.locator('a[data-lang-switch="en"]')).toHaveAttribute('href', en);
      await expect(footer.locator('a[data-lang-switch="es"]')).toHaveAttribute('href', es);
    });
  }
}

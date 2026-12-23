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

// Main actions on a phone take a tap anywhere in 44 × 44 px around their
// centre (`tap-target`, src/styles/tailwind.css), and no two areas overlap.
// These controls are shown to a signed-in person; the test unhides them.
// Rows built by scripts (My observations, comments) are checked in
// tests/unit/touch-targets.test.ts.
const TARGETS: Array<{ path: string; selectors: string[] }> = [
  { path: '/es/perfil/ajustes/privacy/', selectors: ['.rastrum-preset-btn', '[role="radiogroup"] [role="radio"]'] },
  { path: '/es/perfil/ajustes/data/', selectors: ['a:has(+ #delete-account-form)'] },
  { path: '/es/u/', selectors: ['[data-pp-overflow-trigger]'] },
];

test.describe('touch targets on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  for (const { path, selectors } of TARGETS) {
    test(path, async ({ page }) => {
      // The markup as served: the pages' scripts would send a visitor to sign-in.
      await page.route(/\/_astro\/.*\.js(\?.*)?$/, (route) => route.abort());
      await page.goto(path);
      await page.waitForLoadState('domcontentloaded');
      const problems = await page.evaluate((sels) => {
        const out: string[] = [];
        const els = sels.flatMap((s) => [...document.querySelectorAll<HTMLElement>(s)]);
        if (!els.length) return ['no control found'];
        for (const el of els) {
          for (let p: HTMLElement | null = el; p; p = p.parentElement) {
            p.classList.remove('hidden');
            p.removeAttribute('hidden');
          }
        }
        const areas = els.map((el) => {
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const name = (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30);
          for (const [x, y] of [[cx - 21, cy], [cx + 21, cy], [cx, cy - 21], [cx, cy + 21]]) {
            const hit = document.elementFromPoint(x, y);
            if (!hit || !el.contains(hit)) out.push(`${name}: a tap ${Math.round(x - cx)},${Math.round(y - cy)} px from its centre misses it`);
          }
          const w = Math.max(r.width, 44) / 2;
          const h = Math.max(r.height, 44) / 2;
          const py = cy + window.scrollY;
          return { name, l: cx - w, r: cx + w, t: py - h, b: py + h };
        });
        // Overlap, in page coordinates.
        for (let i = 0; i < areas.length; i++) {
          for (let j = i + 1; j < areas.length; j++) {
            const a = areas[i], b = areas[j];
            if (a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b) out.push(`${a.name} and ${b.name} overlap`);
          }
        }
        return out;
      }, selectors);
      expect(problems).toEqual([]);
    });
  }
});

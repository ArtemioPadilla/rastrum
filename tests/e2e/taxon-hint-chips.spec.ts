import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// The quick-taxon chip rows on Observe (ObserveView2) and the classic form
// (ObservationForm): every hint is visible, single-select with aria-pressed,
// and the row wraps on a phone instead of pushing the page sideways.
// Routing of the selected hint into the cascade is covered by
// tests/unit/taxon-hint-chips.test.ts.

const SURFACES = [
  { name: 'observe', chip: '.obs2-taxon-chip', paths: { en: '/en/observe/', es: '/es/observar/' } },
  { name: 'classic form', chip: '.taxon-chip', paths: { en: '/en/observe/classic/', es: '/es/observar/clasico/' } },
] as const;

const LABELS = {
  en: { reptile: 'Reptile', amphibian: 'Amphibian', fish: 'Fish', arachnid: 'Arachnid' },
  es: { reptile: 'Reptil', amphibian: 'Anfibio', fish: 'Pez', arachnid: 'Arácnido' },
} as const;

const NEW_HINTS = {
  reptile: 'Animalia.Reptilia',
  amphibian: 'Animalia.Amphibia',
  fish: 'Animalia.Actinopterygii',
  arachnid: 'Animalia.Arachnida',
} as const;

async function pressedHints(page: Page, chip: string) {
  return page.locator(`${chip}[aria-pressed="true"]`).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.hint));
}

for (const vp of [
  { name: 'desktop', use: { viewport: { width: 1280, height: 900 } } },
  { name: 'phone', use: { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true } },
] as const) {
  test.describe(`taxon hint chips (${vp.name})`, () => {
    test.use(vp.use);

    for (const s of SURFACES) {
      for (const lang of ['en', 'es'] as const) {
        test(`${s.name} ${lang}: nine chips, single-select, no overflow`, async ({ page }) => {
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(e.message));
          await dismissConsent(page);
          await page.goto(s.paths[lang], { waitUntil: 'domcontentloaded' });

          const chips = page.locator(s.chip);
          await expect(chips).toHaveCount(9);
          for (const i of Array.from({ length: 9 }, (_, n) => n)) await expect(chips.nth(i)).toBeVisible();

          for (const [key, hint] of Object.entries(NEW_HINTS)) {
            const chip = page.locator(`${s.chip}[data-hint="${hint}"]`);
            await expect(chip).toContainText(LABELS[lang][key as keyof typeof NEW_HINTS]);
          }

          // Single-select: pick Amphibian, then Fish, then Fish again (clears).
          const press = (hint: string) => {
            const c = page.locator(`${s.chip}[data-hint="${hint}"]`);
            return vp.name === 'phone' ? c.tap() : c.click();
          };
          await press(NEW_HINTS.amphibian);
          await expect.poll(() => pressedHints(page, s.chip)).toEqual([NEW_HINTS.amphibian]);

          // The selected chip stays readable under the pointer: hover styles
          // must not recolour its label or replace its fill.
          if (vp.name === 'desktop') {
            await page.addStyleTag({ content: '*{transition:none!important}' });
            const active = page.locator(`${s.chip}[data-hint="${NEW_HINTS.amphibian}"]`);
            await active.hover();
            for (const dark of [false, true]) {
              const { color, bg } = await active.evaluate((el, d) => {
                document.documentElement.classList.toggle('dark', d);
                const cs = getComputedStyle(el);
                return { color: cs.color, bg: cs.backgroundColor };
              }, dark);
              expect({ dark, color, bg }).toEqual({ dark, color: 'rgb(255, 255, 255)', bg: 'rgb(4, 120, 87)' }); // white on emerald-700
            }
            await page.evaluate(() => document.documentElement.classList.remove('dark'));
          }
          await press(NEW_HINTS.fish);
          await expect.poll(() => pressedHints(page, s.chip)).toEqual([NEW_HINTS.fish]);
          await press(NEW_HINTS.fish);
          await expect.poll(() => pressedHints(page, s.chip)).toEqual([]);

          // The row wraps inside its container; nothing pushes the page wider
          // than the viewport.
          const overflow = await chips.first().evaluate((first) => {
            const row = first.parentElement!.getBoundingClientRect();
            const out = [...first.parentElement!.children]
              .map((c) => c.getBoundingClientRect())
              .filter((r) => r.width > 0 && (r.right > row.right + 0.5 || r.left < row.left - 0.5));
            return { chipsOutside: out.length, pageWider: document.documentElement.scrollWidth > window.innerWidth };
          });
          expect(overflow).toEqual({ chipsOutside: 0, pageWider: false });

          expect(errors).toEqual([]);
        });
      }
    }
  });
}

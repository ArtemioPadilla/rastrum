import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// On a phone the bottom bar's camera button rises above the bar, and a
// toast at the old offsets (bottom-6, bottom-20, 5rem) sat on top of it.
// Every bottom toast uses .toast-offset (src/styles/tailwind.css), which
// must clear the button as MobileBottomBar draws it.

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** Tailwind spacing unit -> rem (h-16 = 4rem). */
const rem = (n: string) => Number(n) * 0.25;

describe('.toast-offset clears the camera button', () => {
  it('sits above the bar, the button and its ring', () => {

    const offset = Number(toastRule().match(/bottom:[^;]*?calc\(([\d.]+)rem \+ env\(safe-area-inset-bottom\)\)/)![1]);
    expect(offset).toBeGreaterThan(fabTop());
  });

  it('the micro-survey card on a phone also sits above the button', () => {
    const cls = read('src/components/MicroSurvey.astro').match(/id="micro-survey"[\s\S]*?class="([^"]+)"/)![1];
    const bottom = Number(cls.match(/(?:^|\s)bottom-\[calc\(([\d.]+)rem\+env\(safe-area-inset-bottom\)\)\]/)![1]);
    expect(bottom).toBeGreaterThan(fabTop());
  });

  it('is narrow enough to clear the round buttons on the right', () => {
    // A centred toast of max-width 100vw - X ends X/2 from the right edge.
    const cut = Number(toastRule().match(/max-width:\s*calc\(100vw - ([\d.]+)rem\)/)![1]);
    for (const p of ['src/components/ReportIssueButton.astro', 'src/components/GlobalShareFab.astro']) {
      const cls = read(p).match(/class="([^"]*\bfixed\b[^"]*\bright-(\d+)\b[^"]*)"/)!;
      const right = rem(cls[2]);
      const width = rem(cls[1].match(/(?:^|\s)w-(\d+)\b/)![1]);
      expect(cut / 2, p).toBeGreaterThan(right + width);
    }
  });
});

/** How far above the screen's bottom the camera button reaches (rem), from MobileBottomBar's classes. */
function fabTop(): number {
  const bar = read('src/components/MobileBottomBar.astro');
  const barHeight = rem(bar.match(/id="mbb-authed"[^>]*\bh-(\d+)\b/)![1]);
  const fab = bar.match(/id="mbb-fab"[\s\S]*?class="([^"]+)"/)![1];
  const rise = rem(fab.match(/-top-(\d+)\b/)![1]);
  const ring = Number(fab.match(/\bring-(\d+)\b/)![1]) / 16; // px -> rem
  return barHeight + rise + ring;
}

/** The phone rule for .toast-offset (the first one, outside the sm media query). */
function toastRule(): string {
  return read('src/styles/tailwind.css').match(/\.toast-offset\s*\{([^}]*)\}/)![1];
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|astro)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

// The console has no bottom bar; the quick-capture overlay covers it.
const NO_BOTTOM_BAR = /^src\/components\/(?:Console\w+|console\/\w+|QuickObserveCapture)\.astro$/;

describe('bottom toasts use .toast-offset', () => {
  it('no centred fixed element sets its own bottom offset', () => {
    const offenders: string[] = [];
    for (const abs of sourceFiles(join(ROOT, 'src'))) {
      const file = relative(ROOT, abs).split('\\').join('/');
      if (NO_BOTTOM_BAR.test(file)) continue;
      for (const m of readFileSync(abs, 'utf8').matchAll(/["'`]([^"'`\n]*\bfixed\b[^"'`\n]*)["'`]/g)) {
        const cls = m[1];
        if (/\bleft-1\/2\b/.test(cls) && /(?:^|\s)bottom-(?!0\b)/.test(cls)) offenders.push(`${file}: ${cls.slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('a toast on .toast-offset sets no width cap of its own on a phone', () => {
    const offenders: string[] = [];
    for (const abs of sourceFiles(join(ROOT, 'src'))) {
      const file = relative(ROOT, abs).split('\\').join('/');
      for (const m of readFileSync(abs, 'utf8').matchAll(/["'`]([^"'`\n]*\btoast-offset\b[^"'`\n]*)["'`]/g)) {
        if (/(?:^|\s)max-w-/.test(m[1])) offenders.push(`${file}: ${m[1].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it.each(['src/lib/toast.ts', 'src/lib/karma-toast.ts', 'src/components/Toast.astro'])('%s', (p) => {
    expect(read(p)).toContain('toast-offset');
  });
});

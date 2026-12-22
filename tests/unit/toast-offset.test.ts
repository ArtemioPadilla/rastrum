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
    const bar = read('src/components/MobileBottomBar.astro');
    const barHeight = rem(bar.match(/id="mbb-authed"[^>]*\bh-(\d+)\b/)![1]);
    const fab = bar.match(/id="mbb-fab"[\s\S]*?class="([^"]+)"/)![1];
    const rise = rem(fab.match(/-top-(\d+)\b/)![1]);
    const ring = Number(fab.match(/\bring-(\d+)\b/)![1]) / 16; // px -> rem
    const fabTop = barHeight + rise + ring;

    const css = read('src/styles/tailwind.css');
    const offset = Number(css.match(/\.toast-offset\s*\{\s*bottom:\s*calc\(([\d.]+)rem \+ env\(safe-area-inset-bottom\)\)/)![1]);
    expect(offset).toBeGreaterThan(fabTop);
  });
});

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

  it.each(['src/lib/toast.ts', 'src/lib/karma-toast.ts', 'src/components/Toast.astro'])('%s', (p) => {
    expect(read(p)).toContain('toast-offset');
  });
});

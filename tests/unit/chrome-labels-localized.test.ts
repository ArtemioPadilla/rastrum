/**
 * The chrome every page shares (header, footer, drawer, bottom bar, dialogs
 * BaseLayout mounts) names its controls for screen readers in the page's
 * language: no aria-label or title written as a fixed English string.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const COMPONENTS = join(ROOT, 'src', 'components');

// What BaseLayout and Header import from src/components.
function chromeFiles(): string[] {
  const out = new Set<string>();
  for (const [file, dir] of [[join(ROOT, 'src/layouts/BaseLayout.astro'), '../components/'], [join(COMPONENTS, 'Header.astro'), './']] as const) {
    out.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/from '([^']+\.astro)'/g)) {
      if (m[1].startsWith(dir)) out.add(join(COMPONENTS, m[1].slice(dir.length)));
    }
  }
  return [...out];
}

// Names that read the same in both languages.
const SAME_IN_BOTH = new Set(['GitHub', 'Rastrum']);

describe('shared chrome labels follow the page language', () => {
  it('has no fixed English aria-label or title', () => {
    const files = chromeFiles();
    expect(files.length).toBeGreaterThan(10);
    const bad: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\b(aria-label|title)="([A-Za-z][^"{}$]*)"/g)) {
        if (!SAME_IN_BOTH.has(m[2])) bad.push(`${f.slice(ROOT.length + 1)}: ${m[1]}="${m[2]}"`);
      }
    }
    expect(bad).toEqual([]);
  });
});

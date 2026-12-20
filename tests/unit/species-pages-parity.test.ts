/**
 * EN/ES parity for the generated species pages: both locales render the
 * same shared views and differ only in `lang` (CLAUDE.md hard rule).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');

describe('species pages EN/ES parity', () => {
  it.each([
    ['src/pages/en/species/[slug].astro', 'src/pages/es/especies/[slug].astro'],
    ['src/pages/en/species/index.astro', 'src/pages/es/especies/index.astro'],
  ])('%s mirrors %s', (en, es) => {
    expect(read(es).replace("const lang = 'es';", "const lang = 'en';")).toBe(read(en));
  });

  it('i18n species_page keys match across locales', async () => {
    const en = JSON.parse(read('src/i18n/en.json')).species_page;
    const es = JSON.parse(read('src/i18n/es.json')).species_page;
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
  });
});

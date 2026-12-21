/**
 * Every "How do I change this?" link in the algorithms catalog must land on
 * a real page, in both languages. settings_path holds a bare route
 * ('/profile/settings/privacy'); the consumers used it as is, so
 * /docs/algorithms/ and the "Why am I seeing this?" dialog linked to
 * /profile/settings/privacy/, which is a 404 (pages live under
 * src/pages/{en,es}/). settingsHref() adds the locale; both consumers use it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALGORITHMS, settingsHref, type AlgorithmId } from '../../src/lib/algorithms';

const ROOT = join(__dirname, '../..');
const PAGES = join(ROOT, 'src/pages');

/** Does a built page exist for this URL path (static file, index, or a
 *  dynamic [param].astro whose getStaticPaths lists the segment)? */
function pageExists(urlPath: string): boolean {
  const segs = urlPath.replace(/^\/|\/$/g, '').split('/');
  const rel = segs.join('/');
  if (existsSync(join(PAGES, `${rel}.astro`)) || existsSync(join(PAGES, rel, 'index.astro'))) return true;
  const dir = join(PAGES, ...segs.slice(0, -1));
  const last = segs[segs.length - 1];
  if (!existsSync(dir)) return false;
  return readdirSync(dir)
    .filter((f) => /^\[[^\].]+\]\.astro$/.test(f))
    .some((f) => {
      const src = readFileSync(join(dir, f), 'utf8');
      const param = f.slice(1, -7);
      return new RegExp(`${param}\\s*:\\s*['"]${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(src);
    });
}

const ids = Object.keys(ALGORITHMS) as AlgorithmId[];
const cases = ids.flatMap((id) => (['en', 'es'] as const).map((lang) => [id, lang] as const));

describe('algorithms settings links', () => {
  it('the resolver works (sanity)', () => {
    expect(pageExists('/en/profile/settings/privacy/')).toBe(true);
    expect(pageExists('/es/perfil/ajustes/privacy/')).toBe(true);
    expect(pageExists('/profile/settings/privacy/')).toBe(false);
    expect(pageExists('/en/profile/settings/nope/')).toBe(false);
  });

  it.each(cases)('%s (%s) links to a page that exists', (id, lang) => {
    const href = settingsHref(id, lang);
    expect(href.startsWith(`/${lang}/`), href).toBe(true);
    expect(href.endsWith('/'), href).toBe(true);
    expect(pageExists(href), href).toBe(true);
  });

  it('both consumers build the link with settingsHref, never from the raw route', () => {
    for (const file of ['src/components/AlgorithmsDocView.astro', 'src/components/WhyAmISeeingThisDialog.astro']) {
      const src = readFileSync(join(ROOT, file), 'utf8');
      expect(src, file).toContain('settingsHref(id, lang)');
      expect(src, file).not.toMatch(/settings_path\.(en|es)/);
    }
  });
});

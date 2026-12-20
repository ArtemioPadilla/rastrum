/**
 * Every page under src/pages/en has an ES counterpart reachable through
 * getAlternateUrl() (and vice versa), so the header/footer/drawer language
 * switchers and the hreflang links never point at a 404. Exceptions need an
 * entry in ALLOWLIST with a reason.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { getAlternateUrl } from '../../src/i18n/utils';
import raw from '../../src/data/species-mx.json';

const ROOT = resolve(__dirname, '../..');
const PAGES = join(ROOT, 'src/pages');
const SAMPLE_SLUG = (raw as { species: { slug: string }[] }).species[0].slug;

/** Pages whose switcher target is intentionally not a 1:1 page, with the reason. */
const ALLOWLIST: Record<string, string> = {
  '/en/profile/lists/': 'EN-only page: no /es/perfil/listas/ exists yet (the switcher lands on a 404 until it does).',
  '/es/docs/surprises/': 'Legacy noindex ES alias of /es/docs/sorpresas/ (#813); maps to /en/docs/surprises/, whose pair is /es/docs/sorpresas/.',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.astro')) out.push(p);
  }
  return out;
}

function routesOf(lang: 'en' | 'es'): string[] {
  return walk(join(PAGES, lang)).map((f) => {
    const rel = '/' + relative(PAGES, f).replace(/\.astro$/, '').replace(/(^|\/)index$/, '').replace('[slug]', SAMPLE_SLUG).replace('[tab]', 'ai');
    return rel.endsWith('/') ? rel : rel + '/';
  });
}

const en = routesOf('en');
const es = routesOf('es');

describe.each([
  { from: 'en', to: 'es' },
  { from: 'es', to: 'en' },
] as const)('$from pages → $to alternate', ({ from, to }) => {
  const fromRoutes = from === 'en' ? en : es;
  const toRoutes = to === 'en' ? en : es;
  const toSet = new Set(toRoutes);
  it('every page maps to an existing page in the other locale', () => {
    const broken = fromRoutes
      .filter((r) => !(r in ALLOWLIST))
      .map((r) => [r, getAlternateUrl(r, to)] as const)
      .filter(([, alt]) => !toSet.has(alt))
      .map(([r, alt]) => `${r} → ${alt}`);
    expect(broken).toEqual([]);
  });

  it('mapping round-trips', () => {
    const back = to === 'es' ? 'en' : 'es';
    const broken = fromRoutes
      .filter((r) => !(r in ALLOWLIST))
      .filter((r) => getAlternateUrl(getAlternateUrl(r, to), back) !== r)
      .map((r) => `${r} → ${getAlternateUrl(r, to)} → ${getAlternateUrl(getAlternateUrl(r, to), back)}`);
    expect(broken).toEqual([]);
  });
});

it('allowlist entries are real pages', () => {
  for (const r of Object.keys(ALLOWLIST)) expect([...en, ...es]).toContain(r);
});

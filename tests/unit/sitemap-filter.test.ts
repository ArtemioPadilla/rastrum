/**
 * Audit 2026-12-19 R5: 150 of 253 sitemap URLs were console, profile,
 * inbox, sign-in, share-target, /u/ or noindex stubs. Pins the policy in
 * scripts/lib/sitemap-filter.mjs, and cross-checks it against the page
 * sources so a new noindex / console page cannot leak into the sitemap.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { includeInSitemap } from '../../scripts/lib/sitemap-filter.mjs';

const ROOT = resolve(__dirname, '../..');
const PAGES = join(ROOT, 'src/pages');
const S = 'https://rastrum.org';
const inc = (p: string, extra?: Set<string>) => includeInSitemap(`${S}${p}`, extra) as boolean;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.astro')) out.push(p);
  }
  return out;
}

function routeOf(file: string): string {
  const rel = '/' + relative(PAGES, file).replace(/\.astro$/, '').replace(/(^|\/)index$/, '');
  return rel.endsWith('/') ? rel : rel + '/';
}

describe('includeInSitemap', () => {
  it.each([
    '/en/', '/es/', '/en/observe/', '/es/observar/', '/en/explore/species/',
    '/es/explorar/especies/', '/en/docs/roadmap/', '/es/docs/sorpresas/',
    '/en/docs/surprises/', '/en/about/', '/es/acerca/', '/en/projects/',
    '/es/comunidad/observadores/',
  ])('keeps public page %s', (p) => {
    expect(inc(p)).toBe(true);
  });

  it.each([
    '/', '/en/console/', '/en/console/users/', '/es/consola/salud/',
    '/en/profile/', '/en/profile/settings/ai/', '/es/perfil/u/seguidores/',
    '/en/inbox/', '/es/bandeja/', '/en/sign-in/', '/es/ingresar/',
    '/en/u/', '/es/u/dex/', '/auth/callback/', '/share-target/', '/share/obs/',
    '/en/projects/detail/', '/es/proyectos/nuevo/', '/es/docs/surprises/',
    '/en/identify/', '/es/identificar/',
  ])('drops %s', (p) => {
    expect(inc(p)).toBe(false);
  });

  it('accepts URLs without a trailing slash', () => {
    expect(inc('/en/console')).toBe(false);
    expect(inc('/en/about')).toBe(true);
  });

  it('drops URLs on any other origin, including lookalike hosts', () => {
    expect(includeInSitemap('https://rastrum.org.evil.example/en/about/')).toBe(false);
    expect(includeInSitemap('https://evil.example/en/about/')).toBe(false);
  });

  it('honours extra noindex paths (thin species pages)', () => {
    const extra = new Set(['/en/species/foo-bar/']);
    expect(inc('/en/species/foo-bar/', extra)).toBe(false);
    expect(inc('/en/species/foo-baz/', extra)).toBe(true);
  });

  it('excludes every static page that renders noindex, the console chrome or a redirect', () => {
    const leaks = walk(PAGES)
      .filter((f) => !f.includes('['))
      .filter((f) => {
        const src = readFileSync(f, 'utf8');
        return /robots="noindex|content="noindex|<ConsoleLayout\b|Astro\.redirect\(/.test(src);
      })
      .map(routeOf)
      .filter((route) => inc(route));
    expect(leaks).toEqual([]);
  });
});

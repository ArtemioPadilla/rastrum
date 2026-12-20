/**
 * scripts/verify-sitemap.mjs fails the build when a sitemap URL is not a
 * built, indexable, non-redirect page (verify the artefact, R5).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditSitemap } from '../../scripts/verify-sitemap.mjs';

let dist: string;
const page = (path: string, head = '') => {
  mkdirSync(join(dist, path), { recursive: true });
  writeFileSync(join(dist, path, 'index.html'), `<!doctype html><html><head>${head}</head><body></body></html>`);
};
const sitemap = (...paths: string[]) =>
  writeFileSync(join(dist, 'sitemap-0.xml'), `<urlset>${paths.map((p) => `<url><loc>https://rastrum.org${p}</loc></url>`).join('')}</urlset>`);

beforeEach(() => { dist = mkdtempSync(join(tmpdir(), 'rastrum-sitemap-')); });
afterEach(() => { rmSync(dist, { recursive: true, force: true }); });

describe('auditSitemap', () => {
  it('passes when every URL is a built indexable page', () => {
    page('en/about'); page('es/acerca');
    sitemap('/en/about/', '/es/acerca/');
    expect(auditSitemap(dist)).toEqual([]);
  });

  it('flags missing, noindex and redirect pages', () => {
    page('en/u', '<meta name="robots" content="noindex,nofollow">');
    page('en/identify', '<meta http-equiv="refresh" content="0;url=/en/observe/">');
    sitemap('/en/u/', '/en/identify/', '/en/ghost/');
    expect(auditSitemap(dist)).toEqual([
      'https://rastrum.org/en/u/: page is noindex',
      'https://rastrum.org/en/identify/: page is a redirect stub',
      'https://rastrum.org/en/ghost/: no built page',
    ]);
  });

  it('flags an empty or missing sitemap', () => {
    expect(auditSitemap(dist)).toEqual(['no sitemap-*.xml in dist']);
    sitemap();
    expect(auditSitemap(dist)).toEqual(['sitemap has no URLs']);
  });
});

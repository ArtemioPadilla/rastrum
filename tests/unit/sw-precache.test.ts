import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectPrecache, injectPrecache, PLACEHOLDER } from '../../scripts/sw-precache.mjs';

let dist: string;
const page = (path: string, body: string) => {
  mkdirSync(join(dist, path), { recursive: true });
  writeFileSync(join(dist, path, 'index.html'), body);
};
const asset = (name: string, body: string) => writeFileSync(join(dist, '_astro', name), body);

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'rastrum-precache-'));
  mkdirSync(join(dist, '_astro'));
});
afterEach(() => { rmSync(dist, { recursive: true, force: true }); });

describe('collectPrecache', () => {
  it('follows CSS, static and dynamic imports, fonts and preloaded stylesheets', () => {
    asset('a.css', '@font-face{src:url(./f.woff2)} b{background:url(data:x)}');
    asset('f.woff2', 'font');
    asset('main.js', 'import{x}from"./dep.js";const d=["_astro/lazy.css"];const l=()=>import("./lazy.js");');
    asset('dep.js', 'export const x=1');
    asset('lazy.js', 'import"./deeper.js"');
    asset('deeper.js', '1');
    asset('lazy.css', 'i{}');
    asset('unused.js', '1');
    page('es/observar', '<link rel="stylesheet" href="/_astro/a.css"><script type="module" src="/_astro/main.js"></script>');
    expect(collectPrecache(dist, ['/es/observar/']).assets).toEqual(
      ['a.css', 'deeper.js', 'dep.js', 'f.woff2', 'lazy.css', 'lazy.js', 'main.js'].map((f) => `/_astro/${f}`),
    );
  });

  it('leaves big lazy chunks out, but never a big one the page needs to start', () => {
    asset('main.js', 'import"./core.js";import("./model.js")');
    asset('core.js', `/*${'c'.repeat(400_000)}*/`);
    asset('model.js', `/*${'m'.repeat(400_000)}*/`);
    page('es', '<script src="/_astro/main.js"></script>');
    const out = collectPrecache(dist, ['/es/']);
    expect(out.assets).toEqual(['/_astro/core.js', '/_astro/main.js']);
    expect(out.skipped).toEqual(['/_astro/model.js']);
  });

  it('fails on a page or a file that was not built', () => {
    expect(() => collectPrecache(dist, ['/es/observar/'])).toThrow('is not built');
    page('es', '<script src="/_astro/gone.js"></script>');
    expect(() => collectPrecache(dist, ['/es/'])).toThrow('gone.js is referenced but not built');
  });
});

describe('injectPrecache', () => {
  it('fills the slot in the real service worker, and fails without it', () => {
    const sw = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8');
    expect(sw.split(PLACEHOLDER)).toHaveLength(2);
    const out = injectPrecache(sw, { pages: ['/es/'], assets: ['/_astro/a.js'] });
    expect(out).toContain('const PRECACHE = {"pages":["/es/"],"assets":["/_astro/a.js"]};');
    expect(() => injectPrecache(out, { pages: [], assets: [] })).toThrow('sw.js has no');
  });
});

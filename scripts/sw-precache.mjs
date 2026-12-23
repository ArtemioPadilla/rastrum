/**
 * Post-build: tell the service worker what the field screens need, so they
 * open with no connection from the very first visit.
 *
 * Walks the built HTML of the routes below, then their CSS and JS (static
 * and dynamic imports), and writes the list into dist/sw.js. Chunks over
 * MAX_DYNAMIC_BYTES reached only through a dynamic import (map renderer,
 * on-device models) are left to load on demand.
 */
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, join, posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const PAGES = [
  '/', '/en/', '/es/',
  '/en/observe/', '/es/observar/',
  '/en/profile/observations/', '/es/perfil/observaciones/',
  // Shown in place of a page with no copy here, offline (public/sw.js).
  '/en/offline/', '/es/sin-conexion/',
];
export const PLACEHOLDER = 'const PRECACHE = { pages: [], assets: [] };';
const MAX_DYNAMIC_BYTES = 300_000;
const MAX_TOTAL_GZIP = 700_000;

/** @returns {{pages: string[], assets: string[], gzipBytes: number, skipped: string[]}} */
export function collectPrecache(distDir, pages = PAGES) {
  const assets = new Map();
  const skipped = new Set();
  const visit = (url, dynamic) => {
    const path = url.split(/[?#]/)[0];
    if (!path.startsWith('/_astro/') || assets.has(path)) return;
    const file = join(distDir, path);
    if (!existsSync(file)) throw new Error(`${path} is referenced but not built`);
    if (dynamic && statSync(file).size > MAX_DYNAMIC_BYTES) { skipped.add(path); return; }
    const body = readFileSync(file);
    assets.set(path, gzipSync(body).length);
    if (!/\.(m?js|css)$/.test(path)) return;
    const text = body.toString('utf8');
    const from = posix.dirname(path);
    for (const m of text.matchAll(/(?:\bfrom|\bimport)\s*["'](\.{1,2}\/[^"']+)["']/g)) visit(posix.resolve(from, m[1]), dynamic);
    for (const m of text.matchAll(/\bimport\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g)) visit(posix.resolve(from, m[1]), true);
    // Stylesheets a lazy chunk preloads: if one is missing the import fails.
    for (const m of text.matchAll(/["'](_astro\/[^"']+\.css)["']/g)) visit(`/${m[1]}`, true);
    if (path.endsWith('.css')) {
      for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
        if (!/^(data:|https?:|#)/.test(m[1])) visit(posix.resolve(from, m[1]), dynamic);
      }
    }
  };
  for (const page of pages) {
    const html = join(distDir, page, 'index.html');
    if (!existsSync(html)) throw new Error(`${page} is not built`);
    for (const m of readFileSync(html, 'utf8').matchAll(/(?:src|href|component-url|renderer-url)=["'](\/_astro\/[^"']+)["']/g)) visit(m[1], false);
  }
  for (const path of assets.keys()) skipped.delete(path);
  return {
    pages: [...pages],
    assets: [...assets.keys()].sort(),
    gzipBytes: [...assets.values()].reduce((a, b) => a + b, 0),
    skipped: [...skipped].sort(),
  };
}

/** Put the list into the service worker source. Throws if the slot is gone. */
export function injectPrecache(source, { pages, assets }) {
  if (!source.includes(PLACEHOLDER)) throw new Error(`sw.js has no \`${PLACEHOLDER}\` line`);
  return source.replace(PLACEHOLDER, `const PRECACHE = ${JSON.stringify({ pages, assets })};`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const list = collectPrecache(dist);
  const kb = Math.round(list.gzipBytes / 1024);
  if (list.gzipBytes > MAX_TOTAL_GZIP) {
    console.error(`[sw-precache] ${kb} KB gzip is over the ${Math.round(MAX_TOTAL_GZIP / 1024)} KB budget`);
    process.exit(1);
  }
  const sw = join(dist, 'sw.js');
  writeFileSync(sw, injectPrecache(readFileSync(sw, 'utf8'), list));
  console.log(`[sw-precache] ${list.pages.length} pages, ${list.assets.length} files, ${kb} KB gzip; on demand: ${list.skipped.length}`);
}

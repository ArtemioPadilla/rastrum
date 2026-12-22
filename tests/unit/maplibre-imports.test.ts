/**
 * maplibre-gl 6 import guard.
 *
 * v6 is ESM-only with no default export: `import maplibregl from 'maplibre-gl'`
 * fails the build and `(await import('maplibre-gl')).default` is `undefined`
 * at runtime, so the map silently never renders. v6 also finds its worker
 * through a URL Vite cannot see, so the worker only ships when
 * src/lib/maplibre.ts imports it with `?url` and calls setWorkerUrl.
 *
 * Rules, enforced by source scan over src/:
 *   1. No default import of maplibre-gl or of src/lib/maplibre.
 *   2. No `.default` read off a maplibre module.
 *   3. Runtime imports of maplibre-gl go through src/lib/maplibre.ts
 *      (type-only `import('maplibre-gl').Map` is fine).
 *   4. src/lib/maplibre.ts sets the worker URL from a `?url` import.
 *   5. No CDN copy of the stylesheet (it drifted to @4 while the JS was @5).
 *   6. Every map shows its credits: the tiles are OpenStreetMap data (ODbL)
 *      and must say so. A map that turns the built-in credit off adds its
 *      own AttributionControl.
 *   7. Every component that builds a map loads MapLibre's stylesheet. Without
 *      it the credits and buttons land outside the map and nobody sees them.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(process.cwd(), 'src');
const LOADER = join(ROOT, 'lib', 'maplibre.ts');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(astro|ts|tsx|js|mjs)$/.test(entry)) out.push(full);
  }
  return out;
}

const MODULE = String.raw`['"](?:maplibre-gl|[./]*lib/maplibre(?:\.ts)?)['"]`;
const DEFAULT_IMPORT = new RegExp(String.raw`import\s+(?!type\b)[A-Za-z_$][\w$]*(?:\s*,[^;'\"]*?\bfrom|\s+from)\s*` + MODULE);
const DOT_DEFAULT = new RegExp(String.raw`import\(\s*` + MODULE + String.raw`[^)]*\)\s*\)?\s*\.default\b`);
const NAMESPACE_DEFAULT = /\bmaplibre(?:gl|GL)?\s*\.\s*default\b/;
const RUNTIME_DIRECT = [
  /import\s+(?!type\b)[^;'"]*from\s*['"]maplibre-gl['"]/,
  /\bawait\s+import\(\s*['"]maplibre-gl['"]/,
  /import\(\s*['"]maplibre-gl['"]\s+as\b/,
];

export function findViolations(path: string, src: string): string[] {
  const out: string[] = [];
  src.split('\n').forEach((line, i) => {
    const at = `${path}:${i + 1}`;
    if (DEFAULT_IMPORT.test(line)) out.push(`${at} default import`);
    if (DOT_DEFAULT.test(line) || NAMESPACE_DEFAULT.test(line)) out.push(`${at} .default`);
    // CDN copies are version-pinned (`maplibre-gl@4.7.1/…`); the package itself never is.
    if (/maplibre-gl@\d/.test(line)) out.push(`${at} CDN stylesheet`);
    if (path !== relative(process.cwd(), LOADER) && RUNTIME_DIRECT.some((re) => re.test(line))) {
      out.push(`${at} runtime import bypasses src/lib/maplibre.ts`);
    }
  });
  return out;
}

describe('maplibre-gl 6 imports', () => {
  it('no source file default-imports maplibre, reads .default, or bypasses the loader', () => {
    const violations = walk(ROOT).flatMap((f) =>
      findViolations(relative(process.cwd(), f), readFileSync(f, 'utf8')),
    );
    expect(violations).toEqual([]);
  });

  it('no map hides the credits of its tiles', () => {
    const hidden = walk(ROOT)
      .filter((f) => {
        const src = readFileSync(f, 'utf8');
        return /attributionControl\s*:\s*false/.test(src) && !/new\s+\w+\.AttributionControl\(/.test(src);
      })
      .map((f) => relative(process.cwd(), f));
    expect(hidden).toEqual([]);
  });

  it('every component that builds a map loads its stylesheet', () => {
    const without = walk(ROOT)
      .filter((f) => {
        const src = readFileSync(f, 'utf8');
        return /new\s+maplibre(?:gl)?\.Map\(/.test(src) && !/<link\s[^>]*href=\{maplibreCssUrl\}/.test(src);
      })
      .map((f) => relative(process.cwd(), f));
    expect(without).toEqual([]);
  });

  it('the loader points maplibre at a Vite-emitted worker', () => {
    const src = readFileSync(LOADER, 'utf8');
    expect(src).toMatch(/import\s+(\w+)\s+from\s+['"]maplibre-gl\/dist\/maplibre-gl-worker\.mjs\?url['"]/);
    expect(src).toMatch(/setWorkerUrl\(\s*workerUrl\s*\)/);
    expect(src).toMatch(/export\s*\*\s*from\s*['"]maplibre-gl['"]/);
  });

  it.each([
    ["import maplibregl from 'maplibre-gl';", 'default import'],
    ["import maplibregl, { Map } from 'maplibre-gl';", 'default import'],
    ["import m from '../lib/maplibre';", 'default import'],
    ["const m = (await import('maplibre-gl')).default;", '.default'],
    ["const m = (await import('../lib/maplibre')).default;", '.default'],
    ['const m = maplibregl.default;', '.default'],
    ["const m = await import('maplibre-gl');", 'bypasses'],
    ["import * as maplibregl from 'maplibre-gl';", 'bypasses'],
    ['<link href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" />', 'CDN'],
    ['<link href="https://cdn.jsdelivr.net/npm/maplibre-gl@6/dist/maplibre-gl.css" />', 'CDN'],
  ])('flags %s', (line, kind) => {
    const v = findViolations('src/x.astro', line);
    expect(v.join('\n')).toContain(kind);
  });

  it.each([
    "import * as maplibregl from '../lib/maplibre';",
    "const m = await import('../lib/maplibre');",
    "type M = import('maplibre-gl').Map;",
    "const s = map.getSource('x') as import('maplibre-gl').GeoJSONSource | undefined;",
    "import type { Map } from 'maplibre-gl';",
    "import maplibreCssUrl from 'maplibre-gl/dist/maplibre-gl.css?url';",
  ])('allows %s', (line) => {
    expect(findViolations('src/x.astro', line)).toEqual([]);
  });
});

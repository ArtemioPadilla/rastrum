/**
 * The static build must never hold the Supabase service-role key: anything
 * it reads can end up in dist/ or the public Actions log, and the role
 * bypasses RLS. Covers every file the `build` npm script runs (following
 * `npm run` and relative imports), scripts/lib/, astro.config.* and src/.
 * Operator-only scripts that are run by hand (backfills, IPT publishing)
 * are out of scope.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const FORBIDDEN = /SERVICE_ROLE/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?[jt]s|astro|json)$/.test(name)) out.push(p);
  }
  return out;
}

/** Script files run by an npm script, following `npm run <name>`. */
function filesOfNpmScript(name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const cmd = pkg.scripts[name] ?? '';
  const files = [...cmd.matchAll(/(?:node|tsx)\s+(scripts\/[^\s&|;]+)/g)].map((m) => join(ROOT, m[1]));
  for (const m of cmd.matchAll(/npm run ([\w:-]+)/g)) files.push(...filesOfNpmScript(m[1], seen));
  return files;
}

/** Adds every relative import reachable from the given files. */
function withImports(files: string[]): string[] {
  const out = new Set<string>();
  const queue = [...files];
  while (queue.length) {
    const f = queue.pop()!;
    if (out.has(f) || !existsSync(f)) continue;
    out.add(f);
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = resolve(dirname(f), m[1].replace(/\?raw$/, ''));
      const hit = [base, `${base}.ts`, `${base}.js`, `${base}.mjs`, join(base, 'index.ts')].find(
        (c) => existsSync(c) && statSync(c).isFile(),
      );
      if (hit && !hit.includes('node_modules')) queue.push(hit);
    }
  }
  return [...out];
}

const buildScripts = withImports(filesOfNpmScript('build'));
const configs = readdirSync(ROOT).filter((n) => /^astro\.config\./.test(n)).map((n) => join(ROOT, n));
const files = [...new Set([...buildScripts, ...withImports(configs), ...walk(join(ROOT, 'scripts/lib')), ...walk(join(ROOT, 'src'))])];

describe('static build never reads the Supabase service-role key', () => {
  it('finds the build chain (non-vacuous)', () => {
    const rel = buildScripts.map((f) => relative(ROOT, f));
    expect(rel).toEqual(expect.arrayContaining([
      'scripts/sitemap-hreflang.js',
      'scripts/verify-sitemap.mjs',
      'scripts/verify-internal-links.mjs',
      'scripts/fetch-about-stats.ts',
      'scripts/generate-og.ts',
    ]));
    expect(configs.length).toBeGreaterThan(0);
  });

  it('no build-time file mentions SERVICE_ROLE', () => {
    const hits = files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f));
    expect(hits).toEqual([]);
  });
});

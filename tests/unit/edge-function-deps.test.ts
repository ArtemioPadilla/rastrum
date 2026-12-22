/**
 * Edge Function dependencies have one home: supabase/functions/deno.json.
 * npm packages are built into supabase/functions/_vendor/ (local files, by
 * scripts/build-functions-vendor.mjs, from exact versions with npm integrity
 * hashes); deno.land std stays remote at exact versions with its hashes in
 * supabase/functions/deno.lock. CI runs the vendor --check, the frozen lock
 * check and the boot check; this test keeps the sources and the map honest.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(__dirname, '../../supabase/functions');
const denoJson = JSON.parse(readFileSync(join(root, 'deno.json'), 'utf8')) as {
  lock?: unknown;
  imports: Record<string, string>;
};
const vendorPkg = JSON.parse(readFileSync(join(root, '_vendor/package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
};
const lock = JSON.parse(readFileSync(join(root, 'deno.lock'), 'utf8')) as {
  remote: Record<string, string>;
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name !== 'node_modules').flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

const SPECIFIER = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
];

function specifiers(source: string): string[] {
  return SPECIFIER.flatMap((re) => [...source.matchAll(re)].map((m) => m[1]));
}

const files = tsFiles(root);
const used = new Map<string, string[]>();
for (const f of files) {
  for (const s of specifiers(readFileSync(f, 'utf8'))) {
    const list = used.get(s) ?? [];
    list.push(relative(root, f));
    used.set(s, list);
  }
}

describe('Edge Function dependencies', () => {
  it('finds the function sources and their imports', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(used.has('@supabase/supabase-js')).toBe(true);
  });

  it('imports only relative paths or names from deno.json', () => {
    const outside = [...used.entries()]
      .filter(([s]) => !s.startsWith('./') && !s.startsWith('../') && !(s in denoJson.imports))
      .map(([s, where]) => `${s} (${where[0]})`);
    expect(outside).toEqual([]);
  });

  it('maps each name to a vendored file or to a remote URL at an exact version', () => {
    const bad = Object.entries(denoJson.imports)
      .filter(([, target]) => !/^\.\/_vendor\/[a-z0-9-]+\.ts$/.test(target)
        && !/^https:\/\/deno\.land\/std@\d+\.\d+\.\d+\//.test(target))
      .map(([name]) => name);
    expect(bad).toEqual([]);
  });

  it('never fetches from esm.sh', () => {
    expect(Object.values(denoJson.imports).filter((t) => t.includes('esm.sh'))).toEqual([]);
  });

  it('points every vendored name at a wrapper typed from the exact npm version it was built from', () => {
    const wrong: string[] = [];
    for (const [name, target] of Object.entries(denoJson.imports)) {
      if (!target.startsWith('./_vendor/')) continue;
      const file = join(root, target);
      if (!existsSync(file)) { wrong.push(`${name}: ${target} missing`); continue; }
      const types = readFileSync(file, 'utf8').match(/@ts-types="npm:(.+)@(\d+\.\d+\.\d+)"/);
      if (!types || types[1] !== name || types[2] !== vendorPkg.dependencies[name]) {
        wrong.push(`${name}: types ${types?.[1]}@${types?.[2]}, package.json ${vendorPkg.dependencies[name]}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('builds from exact npm versions only', () => {
    expect(Object.entries(vendorPkg.dependencies).filter(([, v]) => !/^\d+\.\d+\.\d+$/.test(v))).toEqual([]);
  });

  it('has a lock entry for every remote URL in deno.json', () => {
    const unlocked = Object.values(denoJson.imports).filter((url) => url.startsWith('https://') && !(url in lock.remote));
    expect(unlocked).toEqual([]);
  });

  it('makes the deploy bundler check std against a frozen lock that holds nothing else', () => {
    expect(denoJson.lock).toEqual({ path: './deno.lock', frozen: true });
    const stdLock = JSON.parse(readFileSync(join(root, 'deno.lock'), 'utf8')) as Record<string, unknown>;
    // npm entries would make the bundler download every one of them.
    expect(Object.keys(stdLock).sort()).toEqual(['remote', 'version']);
    const typesLock = JSON.parse(readFileSync(join(root, 'deno.types.lock'), 'utf8')) as { remote: Record<string, string> };
    expect(stdLock.remote).toEqual(typesLock.remote);
  });

  it('opens no Dependabot version PRs for the vendored packages, and audits them weekly instead', () => {
    const dependabot = readFileSync(join(__dirname, '../../.github/dependabot.yml'), 'utf8');
    const entry = dependabot.slice(dependabot.indexOf('directory: /supabase/functions/_vendor'));
    expect(entry.slice(0, entry.indexOf('- package-ecosystem'))).toMatch(/open-pull-requests-limit: 0\n/);
    const scans = readFileSync(join(__dirname, '../../.github/workflows/scheduled-scans.yml'), 'utf8');
    const job = scans.slice(scans.indexOf('  vendor-advisories:'), scans.indexOf('  lighthouse:'));
    expect(job).toContain('working-directory: supabase/functions/_vendor');
    expect(job).toMatch(/npm audit --package-lock-only --omit=dev --audit-level=high\n/);
    expect(job).not.toMatch(/continue-on-error|\|\|\s*true/);
    const alert = readFileSync(join(__dirname, '../../.github/workflows/ops-alert.yml'), 'utf8');
    expect(alert).toMatch(/\n\s+- Scheduled scans\n/);
  });

  it('has no package in deno.json that no function imports', () => {
    const unused = Object.keys(denoJson.imports).filter((name) => !used.has(name));
    expect(unused).toEqual([]);
  });
});

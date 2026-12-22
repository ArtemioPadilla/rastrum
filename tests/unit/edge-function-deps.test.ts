/**
 * Edge Function dependencies have one home: supabase/functions/deno.json
 * names each package and its exact version, and supabase/functions/deno.lock
 * holds the hash of every module behind them. The deploy bundler reads both
 * (it finds deno.json above each function and refuses a module whose hash
 * differs from the lock). CI runs `scripts/functions-deps.sh check` (frozen)
 * and `boot`; this test keeps the sources from going around deno.json.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(__dirname, '../../supabase/functions');
const denoJson = JSON.parse(readFileSync(join(root, 'deno.json'), 'utf8')) as {
  imports: Record<string, string>;
};
const lock = JSON.parse(readFileSync(join(root, 'deno.lock'), 'utf8')) as {
  remote: Record<string, string>;
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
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

  it('pins every package in deno.json to an exact version', () => {
    const loose = Object.entries(denoJson.imports)
      .filter(([, url]) => !/^https:\/\/(esm\.sh\/(@[^/@]+\/)?[^/@]+|deno\.land\/std)@\d+\.\d+\.\d+(\/|$)/.test(url))
      .map(([name]) => name);
    expect(loose).toEqual([]);
  });

  it('has a lock entry for every package in deno.json', () => {
    const unlocked = Object.values(denoJson.imports).filter((url) => !(url in lock.remote));
    expect(unlocked).toEqual([]);
  });

  it('has no package in deno.json that no function imports', () => {
    const unused = Object.keys(denoJson.imports).filter((name) => !used.has(name));
    expect(unused).toEqual([]);
  });
});

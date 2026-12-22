/**
 * Every translation an .astro template reads exists in both languages.
 *
 * The views cast the translation tree (`tr.profile as unknown as
 * Record<string, string>`), so tsc cannot see a wrong path, and Astro
 * renders `undefined` as nothing: the suspension notice and the appeal
 * page were blank because their texts sat under another namespace. This
 * follows `const x = t(lang)` and the constants derived from it, and
 * reports each `x.some.key` that is missing. Reads with a fallback
 * (`??`, `||`, `?.`) are left alone, and so are client scripts.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);
const at = (tree: unknown, path: string[]): unknown =>
  path.reduce<unknown>((o, k) => (isNode(o) ? o[k] : undefined), tree);
const keys = (dotted: string) => dotted.split('.').filter(Boolean);

function astroFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) return astroFiles(f);
    return f.endsWith('.astro') ? [f] : [];
  });
}

/** Constants that hold the translation tree or a branch of it. */
function branches(source: string, tree: Node): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const m of source.matchAll(/const (\w+) = t\([^()]*\);/g)) found.set(m[1], []);
  const derived = /const (\w+)\s*=\s*(\(*)(\w+)((?:\.\w+)*)([^;]*?);/gs;
  for (let pass = 0; pass < 3; pass++) {
    for (const [, name, paren, base, dotted, rest] of source.matchAll(derived)) {
      const parent = found.get(base);
      if (!parent || found.has(name)) continue;
      const tail = !rest.trim() ? ''
        : paren ? rest.match(/^\s*as[\s\S]*?\)\s*((?:\.\w+)*)(?:\s+as\s+(?:unknown as )?[\w<>, ]+)?$/)?.[1]
        : rest.match(/^\s*as\s+(?:unknown as )?[\w<>, ]+()$/)?.[1];
      if (tail === undefined) continue;
      const path = [...parent, ...keys(dotted), ...keys(tail)];
      if (isNode(at(tree, path))) found.set(name, path);
    }
  }
  return found;
}

/** Client scripts reuse names like `tr` for table rows. */
function withoutScripts(source: string): string {
  const [head, ...rest] = source.split('<script');
  return head + rest.map((part) => part.slice(part.indexOf('</script>'))).join('');
}

function missingKeys(source: string): string[] {
  const template = withoutScripts(source);
  const missing = new Set<string>();
  for (const [name, path] of branches(template, en)) {
    const reads = new RegExp(`(?<![\\w.$'"\`/-])${name}((?:\\.\\w+)+)(\\s*(?:\\?\\?|\\|\\||\\?\\.))?`, 'g');
    for (const [, dotted, fallback] of template.matchAll(reads)) {
      if (fallback) continue;
      const here = [...path];
      for (const k of keys(dotted)) {
        if (!isNode(at(en, here))) break;
        here.push(k);
        if (at(en, here) === undefined || at(es, here) === undefined) { missing.add(here.join('.')); break; }
      }
    }
  }
  return [...missing];
}

describe('translations read by the templates', () => {
  it('exist in English and Spanish', () => {
    const files = astroFiles('src');
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((f) => missingKeys(readFileSync(f, 'utf8')).map((k) => `${f}: ${k}`));
    expect(found).toEqual([]);
  });

  it('are followed through casts, and a fallback is allowed', () => {
    const page = `---
      const tr = t(lang);
      const cast = tr.profile as unknown as Record<string, string>;
      const deep = (tr as unknown as { community: Copy }).community;
    ---
    <p>{cast.nope}</p><p>{deep.nothing}</p><p>{tr.absent.title}</p>
    <p>{cast.maybe ?? 'x'}</p><p>{cast.display_name}</p>
    <script>const tr = row(); tr.className;</script>`;
    expect(missingKeys(page)).toEqual(['absent', 'profile.nope', 'community.nothing']);
  });
});

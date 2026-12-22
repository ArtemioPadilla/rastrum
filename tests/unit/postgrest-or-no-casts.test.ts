import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// PostgREST refuses a cast inside or=() (`before::text.ilike…` is a 400,
// PGRST100), so a filter written that way never returns a row: the console
// audit-log search failed like this for months. Search a cast column in SQL
// (see search_admin_audit) instead.

const ROOT = join(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs|astro)$/.test(name) ? [path] : [];
  });
}

/** The text between the parenthesis at `open` and the one that closes it. */
function argumentAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Each `.or(…)` call in `text` whose argument holds `::`. */
function castsInOrFilters(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/\.or\s*\(/g)) {
    const arg = argumentAt(text, m.index! + m[0].length - 1);
    if (arg.includes('::')) found.push(`${m[0]}${arg.slice(0, 80)})`);
  }
  return found;
}

describe('castsInOrFilters', () => {
  it('finds a cast in an .or() string', () => {
    expect(castsInOrFilters("q.or('before::text.ilike.%a%')")).toHaveLength(1);
    expect(castsInOrFilters('q.or(\n  `reason.ilike.%${x}%,after::text.ilike.%${x}%`\n)')).toHaveLength(1);
  });
  it('passes filters without a cast', () => {
    expect(castsInOrFilters("q.or('expires_at.is.null,expires_at.gt.' + now()).eq('a', b)")).toEqual([]);
    expect(castsInOrFilters("q.or('username.ilike.%a%'); const t = x as unknown; a::b")).toEqual([]);
  });
});

describe('no cast inside a PostgREST or= filter', () => {
  it('in src/', () => {
    const offenders = sourceFiles(join(ROOT, 'src')).flatMap((path) =>
      castsInOrFilters(readFileSync(path, 'utf8')).map((call) => `${relative(ROOT, path)}: ${call}`));
    expect(offenders).toEqual([]);
  });
});

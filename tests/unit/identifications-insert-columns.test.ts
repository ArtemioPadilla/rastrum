/**
 * Every literal identifications insert names only real columns. PostgREST
 * rejects an unknown column (PGRST204) and the row is not written; the REST
 * API and the MCP server both once inserted identifier_id, which does not
 * exist, so a species name sent with an observation was dropped.
 * The general client-schema contract check lives in db-validate.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');

function columns(table: string): Set<string> {
  const cols = new Set<string>();
  const body = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}\\s*\\(([\\s\\S]*?)\\n\\);`))?.[1] ?? '';
  for (const m of body.matchAll(/^\s+([a-z_][a-z0-9_]*)\s+[a-z]/gm)) cols.add(m[1]);
  for (const m of schema.matchAll(new RegExp(`ALTER TABLE (?:IF EXISTS )?public\\.${table}\\b([^;]*);`, 'g'))) {
    for (const c of m[1].matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z_][a-z0-9_]*)/g)) cols.add(c[1]);
  }
  return cols;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.isFile() && /\.(astro|ts)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Keys of each object literal passed to .from('identifications').insert({...}). */
function insertKeys(src: string): string[][] {
  const out: string[][] = [];
  for (const m of src.matchAll(/\.from\(\s*['"]identifications['"]\s*\)\s*\.insert\(\s*\{/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    while (i < src.length && depth > 0) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    const body = src.slice(start, i - 1);
    // top-level keys only
    let d = 0;
    const keys: string[] = [];
    for (const line of body.split('\n')) {
      if (d === 0) {
        const k = line.match(/^\s*([a-z_][a-z0-9_]*)\s*[:,]/);
        if (k) keys.push(k[1]);
      }
      for (const ch of line) { if (ch === '{' || ch === '[') d++; else if (ch === '}' || ch === ']') d--; }
    }
    out.push(keys);
  }
  return out;
}

describe('identifications inserts', () => {
  const cols = columns('identifications');
  const all = [...files(join(ROOT, 'src')), ...files(join(ROOT, 'supabase/functions'))];
  const found = all.flatMap((f) => insertKeys(readFileSync(f, 'utf8')).map((keys) => ({ f: relative(ROOT, f), keys })));

  it('finds the inserts (sanity)', () => {
    expect(cols.has('scientific_name')).toBe(true);
    expect(found.map((x) => x.f)).toEqual(expect.arrayContaining([
      'supabase/functions/api/index.ts', 'supabase/functions/mcp/index.ts',
    ]));
  });

  it('name only columns the table has', () => {
    const bad = found.flatMap(({ f, keys }) => keys.filter((k) => !cols.has(k)).map((k) => `${f}: ${k}`));
    expect(bad).toEqual([]);
  });
});

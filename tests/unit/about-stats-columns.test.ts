/**
 * fetch-about-stats.ts counts rows through PostgREST with ?select=<col> and
 * optional <col>=<op>.<value> filters. A column the relation doesn't have is
 * a 400, which the script turns into a null count, so the About page
 * silently shows no number. Pin every selected and filtered column to the
 * relation's real columns in the schema file.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const script = readFileSync(join(ROOT, 'scripts/fetch-about-stats.ts'), 'utf8');

/** Columns of the last CREATE OR REPLACE VIEW public.<name> in the schema. */
function viewColumns(sql: string, name: string): string[] {
  const defs = [...sql.matchAll(new RegExp(`CREATE OR REPLACE VIEW public\\.${name}\\b[^;]*?\\bAS\\s+SELECT\\s+([\\s\\S]*?)\\bFROM\\b`, 'g'))];
  const body = defs.at(-1)?.[1] ?? '';
  return body.replace(/--[^\n]*/g, '').split(',')
    .map((c) => c.trim().split(/\s+AS\s+/i).pop()!.trim().split('.').pop()!)
    .filter(Boolean);
}

/** Columns of public.<name>: CREATE TABLE body plus ADD COLUMN IF NOT EXISTS. */
function tableColumns(sql: string, name: string): string[] {
  const cols = new Set<string>();
  const table = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${name}\\s*\\(([\\s\\S]*?)\\n\\);`));
  for (const m of (table?.[1] ?? '').matchAll(/^\s+([a-z_]+)\s+[a-z]/gm)) cols.add(m[1]);
  for (const m of sql.matchAll(new RegExp(`ALTER TABLE (?:IF EXISTS )?public\\.${name}\\b([^;]*);`, 'g'))) {
    for (const c of m[1].matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z_]+)/g)) cols.add(c[1]);
  }
  return [...cols];
}

const reads = [...script.matchAll(/'([a-z_]+)\?(select=[^']*)'/g)].map((m) => {
  const q = new URLSearchParams(m[2]);
  const filters = [...q.keys()].filter((k) => k !== 'select');
  return { rel: m[1], cols: [...q.get('select')!.split(','), ...filters] };
});

describe('fetch-about-stats selects real columns', () => {
  it('finds the community_observers and observations reads (sanity)', () => {
    expect(reads.map((r) => r.rel).sort()).toEqual(['community_observers', 'observations']);
    expect(viewColumns(schema, 'community_observers')).toContain('username');
  });

  it('every selected column exists on its view or table', () => {
    const bad: string[] = [];
    for (const r of reads) {
      const known = viewColumns(schema, r.rel);
      const cols = known.length ? known : tableColumns(schema, r.rel);
      expect(cols.length, r.rel).toBeGreaterThan(5);
      for (const c of r.cols) if (!cols.includes(c)) bad.push(`${r.rel}.${c}`);
    }
    expect(bad).toEqual([]);
  });

  it('the parsers reject the columns the script used to read', () => {
    expect(viewColumns(schema, 'community_observers')).not.toContain('user_id');
    expect(tableColumns(schema, 'observations')).not.toContain('deleted_at');
  });
});

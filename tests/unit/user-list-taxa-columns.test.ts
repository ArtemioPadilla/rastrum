/**
 * The species-list page reads taxa by name. taxa has common_name_en /
 * common_name_es, not name_en / name_es; selecting a missing column is a
 * PostgREST 400, which left the list and the add-species search empty.
 * The view keeps its name_en / name_es shape through select aliases.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const view = readFileSync(join(ROOT, 'src/components/UserListDetailView.astro'), 'utf8');

function columns(table: string): Set<string> {
  const cols = new Set<string>();
  const body = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}\\s*\\(([\\s\\S]*?)\\n\\);`))?.[1] ?? '';
  for (const m of body.matchAll(/^\s+([a-z_][a-z0-9_]*)\s+[a-z]/gm)) cols.add(m[1]);
  for (const m of schema.matchAll(new RegExp(`ALTER TABLE (?:IF EXISTS )?public\\.${table}\\b([^;]*);`, 'g'))) {
    for (const c of m[1].matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z_][a-z0-9_]*)/g)) cols.add(c[1]);
  }
  return cols;
}

/** Real column names in a select list (alias:column → column). */
const real = (list: string) => list.split(',').map((c) => c.trim().split(':').pop()!.trim()).filter(Boolean);

describe('UserListDetailView taxa reads', () => {
  const taxa = columns('taxa');

  it('the direct taxa select and its filter use real columns', () => {
    const m = view.match(/\.from\('taxa'\)\s*\.select\('([^']*)'\)\s*(?:\/\/[^\n]*\n\s*)?\.or\(`([^`]*)`\)/);
    expect(m).toBeTruthy();
    expect(real(m![1]).filter((c) => !taxa.has(c))).toEqual([]);
    const filterCols = [...m![2].matchAll(/([a-z_]+)\.ilike/g)].map((x) => x[1]);
    expect(filterCols.length).toBe(3);
    expect(filterCols.filter((c) => !taxa.has(c))).toEqual([]);
  });

  it('the embedded taxa columns are real', () => {
    const m = view.match(/taxa:taxon_id\(([^)]*)\)/);
    expect(m).toBeTruthy();
    expect(real(m![1]).filter((c) => !taxa.has(c))).toEqual([]);
  });
});

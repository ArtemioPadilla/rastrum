/**
 * Every SQL suite in tests/sql/ is run by a workflow. A suite no workflow
 * runs rots unseen: social-rls.sql failed on its own fixtures for months.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const workflows = readdirSync(join(ROOT, '.github/workflows'))
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => readFileSync(join(ROOT, '.github/workflows', f), 'utf8'))
  .join('\n');

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A file counts as run when a workflow passes it to psql -f, or when a
 *  suite that runs includes it with \ir (a part shared by one suite). */
function unrunSuites(files: string[], workflowText: string, read: (f: string) => string = () => ''): string[] {
  const sql = files.filter((f) => f.endsWith('.sql'));
  const run = new Set(sql.filter((f) => new RegExp(`-f\\s+"?tests/sql/${escapeRegExp(f)}"?`).test(workflowText)));
  for (let grew = true; grew;) {
    grew = false;
    for (const f of [...run]) {
      for (const m of read(f).matchAll(/^\\ir\s+(\S+\.sql)\s*$/gm)) {
        if (sql.includes(m[1]) && !run.has(m[1])) { run.add(m[1]); grew = true; }
      }
    }
  }
  return sql.filter((f) => !run.has(f));
}

describe('tests/sql suites run in CI', () => {
  it('every .sql file in tests/sql is passed to psql -f by a workflow', () => {
    const read = (f: string) => readFileSync(join(ROOT, 'tests/sql', f), 'utf8');
    expect(unrunSuites(readdirSync(join(ROOT, 'tests/sql')), workflows, read)).toEqual([]);
  });

  it('notices a suite no workflow runs', () => {
    expect(unrunSuites(['a.sql', 'b.sql', 'notes.txt'], 'psql -v ON_ERROR_STOP=1 -f tests/sql/a.sql')).toEqual(['b.sql']);
  });

  it('counts a part included with \\ir by a suite that runs, and only that', () => {
    const files = { 'a.sql': '\\ir a-part.sql\n', 'a-part.sql': 'SELECT 1;', 'c.sql': '\\ir c-part.sql\n', 'c-part.sql': '' };
    const read = (f: string) => files[f as keyof typeof files] ?? '';
    expect(unrunSuites(Object.keys(files), 'psql -f tests/sql/a.sql', read)).toEqual(['c.sql', 'c-part.sql']);
  });
});

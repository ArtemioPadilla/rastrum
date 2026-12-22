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

function unrunSuites(files: string[], workflowText: string): string[] {
  return files
    .filter((f) => f.endsWith('.sql'))
    .filter((f) => !new RegExp(`-f\\s+"?tests/sql/${escapeRegExp(f)}"?`).test(workflowText));
}

describe('tests/sql suites run in CI', () => {
  it('every .sql file in tests/sql is passed to psql -f by a workflow', () => {
    expect(unrunSuites(readdirSync(join(ROOT, 'tests/sql')), workflows)).toEqual([]);
  });

  it('notices a suite no workflow runs', () => {
    expect(unrunSuites(['a.sql', 'b.sql', 'notes.txt'], 'psql -v ON_ERROR_STOP=1 -f tests/sql/a.sql')).toEqual(['b.sql']);
  });
});

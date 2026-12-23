import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// check5 in infra/lint-schema-security.sql and its regression test in
// tests/sql/lint-schema-security.test.sql carry the same two patterns: the
// member tables and the private-profile rule. If they drift, the test no
// longer tests the lint.
const root = join(__dirname, '..', '..');
const lint = readFileSync(join(root, 'infra/lint-schema-security.sql'), 'utf8');
const test = readFileSync(join(root, 'tests/sql/lint-schema-security.test.sql'), 'utf8');

const lit = "'((?:[^']|'')*)'";
function lintPattern(name: string): string {
  const m = lint.match(new RegExp(`\\b${name}\\s+constant text := ${lit};`));
  if (!m) throw new Error(`check5 ${name} pattern not found in the lint`);
  return m[1];
}
function testPattern(name: string): string {
  const m = test.match(new RegExp(`${lit}::text AS ${name}\\b`));
  if (!m) throw new Error(`check5 ${name} pattern not found in the regression test`);
  return m[1];
}

describe('check5 patterns', () => {
  it('the lint and its regression test use the same member-table pattern', () => {
    expect(testPattern('tables')).toBe(lintPattern('tables'));
  });
  it('the lint and its regression test use the same rule pattern', () => {
    expect(testPattern('rule')).toBe(lintPattern('rule'));
  });
  it('the table pattern names species_lists and observations', () => {
    expect(lintPattern('tables')).toContain('observations');
    expect(lintPattern('tables')).toContain('species_lists');
  });
  it('the rule pattern names the rule functions', () => {
    const rule = lintPattern('rule');
    for (const name of ['profiles_closed_to', 'profile_closed_to', 'can_see_facet']) expect(rule).toContain(name);
  });
});

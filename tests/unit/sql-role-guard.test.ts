/**
 * SQL regression suites must actually run under the role they switch to.
 *
 * `SET LOCAL ROLE x` only takes effect inside a transaction block. Outside
 * one, Postgres emits a WARNING and keeps the current role, so an
 * "anon cannot read X" assertion runs as the superuser and passes vacuously.
 * tests/sql/rls.sql's main transaction ends at a ROLLBACK partway through, so
 * anything appended after it was exposed to exactly that.
 *
 * Static half of the guard: every SET LOCAL ROLE sits inside a top-level
 * BEGIN; … ROLLBACK;/COMMIT; span and is immediately followed by a
 * current_user check for the same role. The runtime half is those checks.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const FILES = ['tests/sql/rls.sql', 'tests/sql/chat.sql', 'tests/sql/consensus.sql'];

interface Finding { file: string; line: number; problem: string }

function check(file: string): { findings: Finding[]; switches: number } {
  const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
  const findings: Finding[] = [];
  let inTx = false;
  let switches = 0;
  lines.forEach((raw, i) => {
    const line = raw.replace(/--.*$/, '');
    if (/^BEGIN;\s*$/.test(line)) inTx = true;
    if (/^(ROLLBACK|COMMIT);\s*$/.test(line)) inTx = false;
    const m = line.match(/^\s*SET LOCAL ROLE (\w+);\s*$/);
    if (!m) return;
    switches++;
    const role = m[1];
    if (!inTx) findings.push({ file, line: i + 1, problem: `SET LOCAL ROLE ${role} outside BEGIN;…ROLLBACK;` });
    const next = lines[i + 1] ?? '';
    if (!new RegExp(`IF current_user <> '${role}' THEN RAISE EXCEPTION`).test(next)) {
      findings.push({ file, line: i + 1, problem: `SET LOCAL ROLE ${role} not followed by a current_user guard` });
    }
  });
  return { findings, switches };
}

describe('SQL suites run assertions under the intended role', () => {
  for (const file of FILES) {
    it(`${file}: every role switch is in a transaction and guarded`, () => {
      const { findings, switches } = check(file);
      expect(switches).toBeGreaterThan(0);
      expect(findings).toEqual([]);
    });
  }
});

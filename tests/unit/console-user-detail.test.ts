import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// user.detail answers { ok, audit_id, result, after }: the values are in
// `result` (the audit row, `after`, records only which fields were read).
describe('console user.detail reads the values from result', () => {
  const view = readFileSync(resolve(__dirname, '../../src/components/ConsoleUsersView.astro'), 'utf8');
  it('every call unwraps .result', () => {
    const calls = view.match(/adminClient\.user\.detail\([^;]*;/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/\)\)\.result;$/);
  });
});

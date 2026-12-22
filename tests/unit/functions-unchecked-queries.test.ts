/**
 * Ratchet: supabase-js queries in supabase/functions whose result never
 * looks at `error`. supabase-js returns { error } instead of throwing, so an
 * unchecked write lets a function answer 200 (or a cron report "done") for
 * work that did not happen, and an unchecked read makes a failure look like
 * "nothing there". Same classifier as the browser ratchet
 * (tests/unit/unchecked-queries.test.ts, scripts/lib/unchecked-queries.mjs);
 * tests/unit/functions-unchecked-queries-baseline.json holds today's count
 * per file and may only go down:
 *
 *   - a file with more unchecked queries than its baseline fails (check
 *     `error`: answer non-2xx when the work did not happen, or record it
 *     with recordFunctionError when the answer does not depend on it);
 *   - a file with fewer fails too, until its baseline is lowered.
 *
 * What is left today: the admin handlers' before/after audit snapshots
 * (the handler throws when the target is missing; a failed "after" read
 * leaves the audit row without it) and generate-wrapped.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanFunctions, uncheckedByFile, closeParser } from '../../scripts/lib/unchecked-queries.mjs';

const ROOT = join(__dirname, '../..');
const BASELINE: Record<string, number> = JSON.parse(readFileSync(join(__dirname, 'functions-unchecked-queries-baseline.json'), 'utf8'));

afterAll(() => closeParser());

describe('unchecked queries in supabase/functions (ratchet)', () => {
  const queries = scanFunctions(ROOT);
  const current: Record<string, number> = uncheckedByFile(queries);
  const hint = 'node -e "import(\'./scripts/lib/unchecked-queries.mjs\').then(m=>{const q=m.scanFunctions(process.cwd());m.closeParser();require(\'fs\').writeFileSync(\'tests/unit/functions-unchecked-queries-baseline.json\',JSON.stringify(m.uncheckedByFile(q),null,2)+\'\\\\n\')})"';

  it('scans the functions, not the vendored packages', () => {
    expect(queries.length).toBeGreaterThan(100);
    expect(queries.some((q: { file: string }) => q.file.startsWith('supabase/functions/_vendor/'))).toBe(false);
  });

  it('no file has more unchecked queries than its baseline', () => {
    const over = Object.entries(current)
      .filter(([f, n]) => n > (BASELINE[f] ?? 0))
      .map(([f, n]) => `${f}: ${n} (baseline ${BASELINE[f] ?? 0})`);
    expect(over, 'check `error`: a non-2xx answer when the work did not happen, recordFunctionError when the answer does not depend on it').toEqual([]);
  });

  it('the baseline is lowered when a file improves', () => {
    const under = Object.entries(BASELINE)
      .filter(([f, n]) => (current[f] ?? 0) < n)
      .map(([f, n]) => `${f}: ${current[f] ?? 0} (baseline ${n})`);
    expect(under, `lower the baseline: ${hint}`).toEqual([]);
  });
});

/**
 * CI runs every Edge Function test, not a hand-kept list. Until 2026-12-22
 * the deno-check job ran two of the ~50 test files under supabase/functions,
 * so the rest could break unseen. The step now runs the whole directory,
 * offline (only the local listeners entry points open on import), with the
 * quarantined *.flaky.test.ts left out.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');

function job(name: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  if (start < 0) return '';
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

function denoTestRuns(block: string): string[] {
  return [...block.matchAll(/^\s+run:\s*(deno test .+)$/gm)].map((m) => m[1]);
}

function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return testFiles(p);
    return /\.test\.ts$/.test(name) ? [p] : [];
  });
}

describe('the Edge Function tests in CI', () => {
  const runs = denoTestRuns(job('deno-check'));

  it('one deno test step runs the whole supabase/functions directory', () => {
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatch(/\ssupabase\/functions\/?$/);
    expect(testFiles(join(ROOT, 'supabase/functions')).length).toBeGreaterThan(2);
  });

  it('runs offline: network limited to local listeners', () => {
    const net = runs[0]?.match(/--allow-net(?:=(\S+))?/);
    expect(net?.[1]).toBeDefined();
    for (const host of net![1].split(',')) expect(['localhost', '127.0.0.1', '0.0.0.0']).toContain(host);
    expect(runs[0]).not.toMatch(/--allow-all|\s-A\s/);
  });

  it('leaves out the quarantined *.flaky.test.ts files', () => {
    expect(runs[0]).toContain("--ignore='supabase/functions/**/*.flaky.test.ts'");
  });

  it('npm run test:functions runs the same set the same way', () => {
    const script = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['test:functions'] as string;
    expect(script.replace(' --no-lock', '')).toBe(runs[0]);
  });
});

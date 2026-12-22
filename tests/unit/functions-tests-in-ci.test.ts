/**
 * Every Edge Function test runs in a required check, on Deno 2, offline.
 * The verify job (required) runs `npm run test:functions` after setting up
 * the Deno 2 the functions deploy with; the script runs the whole
 * supabase/functions directory, so a new test file is picked up without
 * touching CI, with --allow-net limited to the local listeners entry points
 * open on import and the quarantined *.flaky.test.ts left out. deno-check
 * (not required) only type-checks.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const script = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['test:functions'] as string;

function job(name: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  if (start < 0) return '';
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe('the Edge Function tests in CI', () => {
  const verify = job('verify');

  it('run in verify, after the Deno 2 setup, with no older Deno set up before them', () => {
    const run = verify.indexOf('run: npm run test:functions');
    const deno2 = verify.search(/deno-version: v2\.\d+\.\d+/);
    expect(run).toBeGreaterThan(0);
    expect(deno2).toBeGreaterThan(0);
    expect(deno2).toBeLessThan(run);
    expect(verify.slice(0, run)).not.toMatch(/deno-version: v1/);
    expect(verify).not.toMatch(/\n\s+if:/); // no condition can skip a step of the required job
  });

  it('the script runs the whole supabase/functions directory', () => {
    expect(script).toMatch(/^deno test .*\ssupabase\/functions\/?$/);
  });

  it('offline: network limited to local listeners', () => {
    const net = script.match(/--allow-net(?:=(\S+))?/);
    expect(net?.[1]).toBeDefined();
    for (const host of net![1].split(',')) expect(['localhost', '127.0.0.1', '0.0.0.0']).toContain(host);
    expect(script).not.toMatch(/--allow-all|\s-A\s/);
  });

  it('leaves out the quarantined *.flaky.test.ts files', () => {
    expect(script).toContain("--ignore='supabase/functions/**/*.flaky.test.ts'");
  });

  it('deno-check no longer runs tests of its own (one place to look)', () => {
    expect(job('deno-check')).not.toMatch(/run:\s*deno test/);
  });
});

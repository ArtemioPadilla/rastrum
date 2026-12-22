/**
 * The Edge Functions' Deno tests run in CI as a directory, so a new test file
 * runs without anyone adding it to a list. Silent-failure row 36.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const ci = readFileSync('.github/workflows/ci.yml', 'utf-8');
const denoTestLines = ci.split('\n').filter((l) => /^\s*run:\s*deno test\b/.test(l));

describe('Deno tests in CI', () => {
  it('one step runs deno test on the whole supabase/functions directory', () => {
    expect(denoTestLines).toHaveLength(1);
    expect(denoTestLines[0].trim().split(/\s+/).at(-1)).toBe('supabase/functions/');
  });

  it('no deno test command names a single test file', () => {
    expect(ci).not.toMatch(/deno test[^\n]*\.test\.ts/);
  });

  it('the step can fail the job', () => {
    const start = ci.indexOf('- name: deno test supabase/functions');
    expect(start).toBeGreaterThan(-1);
    const step = ci.slice(start, ci.indexOf('- name:', start + 10));
    expect(step).not.toMatch(/continue-on-error:\s*true/);
    expect(step).not.toMatch(/\|\|\s*true/);
  });
});

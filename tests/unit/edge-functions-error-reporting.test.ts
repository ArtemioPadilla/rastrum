/**
 * Every Edge Function serves through withErrorReporting().
 *
 * Before this guard only the admin dispatcher wrote to function_errors, so
 * a crash or a 5xx anywhere else never reached the ops heartbeat (which
 * alerts on bursts there). The wrapper is the top-level catch; a new
 * function that calls serve(handler) directly would fail silently again.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const FUNCTIONS = join(__dirname, '../../supabase/functions');

const fnDirs = readdirSync(FUNCTIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .filter((name) => existsSync(join(FUNCTIONS, name, 'index.ts')));

describe('Edge Functions report errors to function_errors', () => {
  it('finds the function directories', () => {
    expect(fnDirs.length).toBeGreaterThan(20);
  });

  it.each(fnDirs)('%s serves through withErrorReporting with its own name', (name) => {
    const src = readFileSync(join(FUNCTIONS, name, 'index.ts'), 'utf8');
    const serveCalls = src.match(/^(?:Deno\.)?serve\(.*$/gm) ?? [];
    expect(serveCalls, 'exactly one top-level serve() call').toHaveLength(1);
    expect(serveCalls[0]).toContain(`withErrorReporting('${name}',`);
    expect(src).toMatch(/import \{[^}]*\bwithErrorReporting\b[^}]*\} from '\.\.\/_shared\/error-reporter\.ts';/);
  });
});

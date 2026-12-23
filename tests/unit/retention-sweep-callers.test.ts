/**
 * retention_sweep() deletes only when called with true, and nothing may do
 * that until the owner says yes: no cron job, workflow, Edge Function or
 * script calls it except the manual dry-run workflow, which passes false
 * inside a read-only transaction and prints names and counts only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const SKIP_DIRS = new Set(['node_modules', '.git', '.worktrees', 'dist', 'tests', '_vendor',
  'playwright-report', 'test-results', '.lighthouseci', '.astro', '.claude']);
const CODE = /\.(sql|sh|bash|ts|mts|js|mjs|cjs|astro|yml|yaml|py|json|toml)$|^Makefile$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (SKIP_DIRS.has(name)) continue;
    const rel = join(dir, name);
    const st = statSync(join(ROOT, rel), { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) walk(rel, out);
    else if (CODE.test(name)) out.push(rel);
  }
  return out;
}

const SCHEMA = 'docs/specs/infra/supabase-schema.sql';
const WORKFLOW = '.github/workflows/retention-dry-run.yml';

// Every file that could run SQL (workflows, cron and schema SQL, Edge
// Functions, scripts, infra/, the Makefile, package.json, the app), tests
// excluded. Line comments (--, #, //) are skipped; nothing else is.
function callers(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const f of walk('.')) {
    const lines = read(f).split('\n').filter((l) =>
      /retention_sweep/.test(l.replace(/\$retention_sweep\$/g, '')) && !/^\s*(--|#|\/\/)/.test(l));
    if (lines.length) found.set(relative('.', f), lines);
  }
  return found;
}

describe('retention_sweep callers', () => {
  it('only the schema (definition) and the dry-run workflow mention it', () => {
    expect([...callers().keys()].sort()).toEqual([WORKFLOW, SCHEMA].sort());
  });

  it('the schema defines it, revokes it from clients and grants it to service_role only, and never calls it', () => {
    const lines = callers().get(SCHEMA)!;
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^CREATE OR REPLACE FUNCTION public\.retention_sweep\(p_apply boolean DEFAULT false\)/);
    expect(lines[1]).toMatch(/^REVOKE ALL ON FUNCTION public\.retention_sweep\(boolean\) FROM PUBLIC, anon, authenticated;$/);
    expect(lines[2]).toMatch(/^GRANT EXECUTE ON FUNCTION public\.retention_sweep\(boolean\) TO service_role;$/);
  });

  it('no cron schedule mentions it', () => {
    expect(read('docs/specs/infra/cron-schedules.sql')).not.toMatch(/retention_sweep/);
  });
});

describe('retention dry-run workflow', () => {
  const yml = read(WORKFLOW);
  const body = yml.replace(/^\s*#.*$/gm, '');

  it('is manual only, takes no inputs and runs from main only', () => {
    expect(body).toMatch(/workflow_dispatch:\s*\{\}/);
    expect(body).not.toMatch(/\binputs\b/);
    expect(body).not.toMatch(/\bschedule:/);
    expect(body).toMatch(/if:\s*github\.ref == 'refs\/heads\/main'/);
    expect(body).toMatch(/^permissions:\s*\{\}/m);
  });

  it('calls retention_sweep(false) once, inside a read-only transaction that is rolled back', () => {
    const calls = body.match(/retention_sweep\([^)]*\)/g) ?? [];
    expect(calls).toEqual(['retention_sweep(false)']);
    const begin = body.indexOf('BEGIN TRANSACTION READ ONLY;');
    const call = body.indexOf('retention_sweep(false)');
    const rollback = body.indexOf('ROLLBACK;');
    expect(begin).toBeGreaterThan(-1);
    expect(begin).toBeLessThan(call);
    expect(call).toBeLessThan(rollback);
    expect(body).not.toMatch(/\bCOMMIT\b|\bp_apply\b|\btrue\b/i);
  });

  it('prints only names, limits and counts that match closed patterns, never psql errors', () => {
    expect(body).toContain('2>/dev/null');
    expect(body).toContain('[[ "$table" =~ ^[a-z_]+$ && "$keep" =~ ^[0-9a-z\\ ]+$ && "$rows" =~ ^[0-9]+$ ]]');
    expect(body).not.toMatch(/echo\s+"?\$out/);
    expect(body).not.toMatch(/cat\s/);
  });

  it('passes the secret through env, not inline in the script', () => {
    expect(body).toMatch(/SUPABASE_DB_URL:\s*\$\{\{\s*secrets\.SUPABASE_DB_URL\s*\}\}/);
    const run = body.slice(body.indexOf('run: |'));
    expect(run).not.toMatch(/\$\{\{\s*secrets\./);
  });
});

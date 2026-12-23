/**
 * retention_sweep() deletes only when called with true, and exactly one
 * caller does: retention_sweep_nightly(), which pg_cron runs once a day
 * ('retention-sweep-nightly') and nothing else calls. The only other caller
 * is the manual dry-run workflow, which passes false inside a read-only
 * transaction and prints names and counts only.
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
const CRON = 'docs/specs/infra/cron-schedules.sql';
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
  it('only the schema, the cron schedules and the dry-run workflow mention it', () => {
    expect([...callers().keys()].sort()).toEqual([CRON, SCHEMA, WORKFLOW].sort());
  });

  it('the schema defines both functions, keeps them from clients, and calls the sweep with true once, from the nightly function', () => {
    const lines = callers().get(SCHEMA)!;
    expect(lines).toEqual([
      expect.stringMatching(/^CREATE OR REPLACE FUNCTION public\.retention_sweep\(p_apply boolean DEFAULT false\)/),
      'REVOKE ALL ON FUNCTION public.retention_sweep(boolean) FROM PUBLIC, anon, authenticated;',
      'GRANT EXECUTE ON FUNCTION public.retention_sweep(boolean) TO service_role;',
      'CREATE OR REPLACE FUNCTION public.retention_sweep_nightly()',
      '  FOR r IN SELECT * FROM public.retention_sweep(true) LOOP',
      'REVOKE ALL ON FUNCTION public.retention_sweep_nightly() FROM PUBLIC, anon, authenticated;',
      'GRANT EXECUTE ON FUNCTION public.retention_sweep_nightly() TO service_role;',
    ]);
    const schema = read(SCHEMA);
    const body = schema.slice(schema.indexOf('CREATE OR REPLACE FUNCTION public.retention_sweep_nightly()'));
    expect(body.slice(0, body.indexOf('$$;'))).toContain('retention_sweep(true)');
  });

  it('nothing anywhere passes true to it except that one line', () => {
    const deleting: string[] = [];
    for (const [f, lines] of callers()) {
      for (const l of lines) {
        if (/retention_sweep\s*\(\s*(true|p_apply\s*=>\s*true|[^)\s])/i.test(l) && !/retention_sweep\(false\)/.test(l)
            && !/^(CREATE|REVOKE|GRANT)\b/.test(l.trim())) deleting.push(`${f}: ${l.trim()}`);
      }
    }
    expect(deleting).toEqual([`${SCHEMA}: FOR r IN SELECT * FROM public.retention_sweep(true) LOOP`]);
  });

  it('pg_cron runs the nightly function once a day, and nothing else schedules or calls it', () => {
    const lines = callers().get(CRON)!;
    expect(lines).toEqual(['    $$ SELECT public.retention_sweep_nightly(); $$']);
    expect(read(CRON)).toMatch(/cron\.schedule\(\s*'retention-sweep-nightly',\s*'\d+ \d+ \* \* \*',\s*\$\$ SELECT public\.retention_sweep_nightly\(\); \$\$\s*\)/);
    expect(read(CRON).match(/retention_sweep(?!_nightly)/g)).toBeNull();
  });

  it('runs at a minute no other job uses', () => {
    const all = read(CRON) + read(SCHEMA);
    const schedules = [...all.matchAll(/cron\.schedule\(\s*'([^']+)',\s*'([^']+)'/g)].map((m) => ({ name: m[1], when: m[2] }));
    const mine = schedules.find((j) => j.name === 'retention-sweep-nightly')!;
    const minute = Number(mine.when.split(' ')[0]);
    const minutes = (field: string): number[] => field.split(',').flatMap((f) => {
      if (f === '*') return Array.from({ length: 60 }, (_, i) => i);
      const step = f.match(/^\*\/(\d+)$/);
      if (step) return Array.from({ length: 60 }, (_, i) => i).filter((i) => i % Number(step[1]) === 0);
      return [Number(f)];
    });
    const clash = schedules.filter((j) => j.name !== mine.name && minutes(j.when.split(' ')[0]).includes(minute));
    expect(clash).toEqual([]);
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

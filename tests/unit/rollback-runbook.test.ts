/**
 * docs/runbooks/rollback.md is read under pressure, so what it names must
 * still exist: the build-sha tag it probes, the workflow inputs and run
 * names it filters on, the scripts it runs, and the weekly rebuild time it
 * warns about.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const doc = read('docs/runbooks/rollback.md');

describe('rollback runbook stays true', () => {
  it('the site probe finds the build-sha tag the layout emits', () => {
    expect(doc).toContain(`<meta name="build-sha" content="[0-9a-f]*"`);
    expect(read('src/layouts/BaseLayout.astro')).toMatch(/<meta name="build-sha" content=\{/);
  });

  it('the run names it filters on are the ones the workflows set', () => {
    expect(doc).toContain('"Deploy functions (push)" or "(all)"');
    expect(read('.github/workflows/deploy-functions.yml')).toMatch(/format\('Deploy functions \(\{0\}\)', inputs\.function\) \|\| 'Deploy functions \(push\)'/);
  });

  it('the branch deploy uses inputs the workflow has', () => {
    const wf = read('.github/workflows/deploy-functions.yml');
    expect(doc).toMatch(/-f function=<function> -f sync_secrets=false/);
    expect(wf).toMatch(/^ {6}function:$/m);
    expect(wf).toMatch(/^ {6}sync_secrets:$/m);
    expect(doc).toContain('"Verify runtime serves every deployed function"');
    expect(wf).toContain('- name: Verify runtime serves every deployed function');
  });

  it('the schema steps use the helper, and the search_path the schema file sets', () => {
    expect(doc).toContain('scripts/schema-function-def.sh --lines <name>');
    expect(doc).toContain('SET search_path TO public, extensions, pg_temp;');
    expect(read('docs/specs/infra/supabase-schema.sql')).toMatch(/^SET search_path TO public, extensions, pg_temp;$/m);
    expect(read('docs/specs/infra/supabase-schema.sql')).toContain('DO $drop_old_digest_recipients$');
  });

  it('the weekly site rebuild time is the one deploy.yml schedules', () => {
    expect(doc).toContain('Wednesday 09:41 UTC');
    expect(read('.github/workflows/deploy.yml')).toMatch(/cron: '41 9 \* \* 3'/);
  });

  it('every repo file it names exists', () => {
    const paths = [...doc.matchAll(/`((?:scripts|docs|tests|supabase)\/[\w./-]+\.(?:sql|sh|md|ts))`/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThanOrEqual(2);
    for (const p of paths) expect(existsSync(join(ROOT, p)), p).toBe(true);
    for (const m of doc.matchAll(/\b([\w-]+-recovery\.md)\b/g)) expect(existsSync(join(ROOT, 'docs/runbooks', m[1])), m[1]).toBe(true);
    for (const m of doc.matchAll(/\]\((\.\.\/)?([\w-]+\.md)\)/g)) {
      expect(existsSync(join(ROOT, 'docs', m[1] ? '' : 'runbooks', m[2])), m[2]).toBe(true);
    }
  });
});

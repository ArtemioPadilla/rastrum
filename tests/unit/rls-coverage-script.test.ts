/**
 * scripts/check-rls-coverage.sh: every policy is tested or allowlisted, and
 * the allowlist only shrinks: an entry for a policy that is now tested, or
 * no longer exists, fails until it is deleted.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(__dirname, '../../scripts/check-rls-coverage.sh');

function run(schema: string, tests: string, allowlist: string) {
  const dir = mkdtempSync(join(tmpdir(), 'rls-cov-'));
  const f = (n: string, c: string) => { const p = join(dir, n); writeFileSync(p, c); return p; };
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RLS_SCHEMA_FILE: f('schema.sql', schema),
      RLS_TESTS_FILE: f('rls.sql', tests),
      RLS_ALLOWLIST_FILE: f('allow.txt', allowlist),
    },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const schema = [
  'CREATE POLICY a_read ON public.a FOR SELECT USING (true);',
  'CREATE POLICY b_read ON public.b FOR SELECT USING (true);',
  'CREATE POLICY same_name ON public.c FOR SELECT USING (true);',
  'CREATE POLICY same_name ON storage.objects FOR SELECT USING (true);',
].join('\n');

describe('check-rls-coverage.sh', () => {
  it('passes when every policy is tested or allowlisted', () => {
    const r = run(schema, '-- policy:public.a.a_read\n-- policy:public.c.same_name\n', 'public.b.b_read  # later\nstorage.objects.same_name  # later\n');
    expect(r.out).toContain('stale-allowlist-entries: 0');
    expect(r.status).toBe(0);
  });

  it('fails on an untested policy that is not allowlisted', () => {
    const r = run(schema, '-- policy:public.a.a_read\n-- policy:public.c.same_name\n', 'storage.objects.same_name  # later\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('public.b.b_read');
  });

  it('fails on an allowlisted policy that is now tested', () => {
    const r = run(schema, '-- policy:public.a.a_read\n-- policy:public.b.b_read\n-- policy:public.c.same_name\n', 'public.b.b_read  # later\nstorage.objects.same_name  # later\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('public.b.b_read (now tested)');
    expect(r.out).toContain('good news, not a regression');
  });

  it('fails on an allowlisted policy that no longer exists', () => {
    const r = run(schema, '-- policy:public.a.a_read\n-- policy:public.c.same_name\n', 'public.b.b_read  # x\nstorage.objects.same_name  # x\npublic.gone.old  # x\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('public.gone.old (no such policy)');
  });

  it('a name shared by two policies does not make the other one stale', () => {
    const r = run(schema, '-- policy:public.a.a_read\n-- policy:public.c.same_name\n', 'public.b.b_read  # x\nstorage.objects.same_name  # x\n');
    expect(r.out).not.toContain('storage.objects.same_name (now tested)');
  });

  // Under pipefail, `printf "$long" | grep -q` reports a miss when grep exits
  // on an early match and printf dies of SIGPIPE: lists of megabytes make that
  // near certain, so a wrong "untested" here is the regression.
  it('finds a match at the start of a long list', () => {
    const longSchema = [
      'CREATE POLICY aaa_marked ON public.a FOR SELECT USING (true);',
      'CREATE POLICY aaa_word ON public.a FOR SELECT USING (true);',
    ].join('\n');
    const markers = Array.from({ length: 60000 }, (_, i) => `-- policy:public.z.zz_${String(i).padStart(6, '0')}`);
    const words = Array.from({ length: 300000 }, (_, i) => `w${String(i).padStart(7, '0')}`);
    const tests = ['-- policy:public.a.aaa_marked', ...markers, 'SELECT aaa_word;', words.join(' ')].join('\n');
    const r = run(longSchema, tests, '');
    expect(r.out).toContain('untested-not-allowlisted: 0');
    expect(r.status).toBe(0);
  }, 30000);
});

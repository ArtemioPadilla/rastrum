/**
 * scripts/advisor-summary.py, the db-advisor-smoke analysis, run on
 * fixture responses shaped like splinter's output (name, level, cache_key
 * = "<lint>_<schema>_<name>"). Only exact cache_key matches are accepted,
 * and nothing about unaccepted findings but lint names and counts is
 * printed: the Actions log is public.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/advisor-summary.py');
const FIX = join(ROOT, 'tests/fixtures/advisor');
const ACCEPTED = join(ROOT, '.github/advisor-accepted.txt');

const hasPython = (() => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let tmp = '';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'advisor-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function run(accepted: string, security = 'security.json', performance = 'performance.json') {
  const res = spawnSync(
    'python3',
    [SCRIPT, '--accepted', accepted, `security=${join(FIX, security)}`, `performance=${join(FIX, performance)}`],
    { encoding: 'utf8' },
  );
  return { status: res.status, out: res.stdout + res.stderr };
}

function acceptedFile(text: string) {
  const p = join(tmp, 'accepted.txt');
  writeFileSync(p, text);
  return p;
}

describe.skipIf(!hasPython)('advisor-summary.py', () => {
  it('the checked-in list accepts public.spatial_ref_sys, so only warnings remain', () => {
    const r = run(ACCEPTED);
    expect(r.status).toBe(0);
    expect(r.out).toContain('security/rls_disabled_in_public accepted: 1');
    expect(r.out).toContain('::warning::advisor WARN security/anon_security_definer_function_executable x1');
    expect(r.out).not.toContain('::error::');
  });

  it('a new table without RLS still fails, and its name is never printed', () => {
    const r = run(ACCEPTED, 'security-new-table.json');
    expect(r.status).toBe(1);
    expect(r.out).toContain('security/rls_disabled_in_public accepted: 1');
    expect(r.out).toContain('::error::advisor ERROR security/rls_disabled_in_public x1');
    expect(r.out).not.toMatch(/fixture_private_table|fixture_secret_fn|obs_public_read/);
  });

  it('without the entry the spatial_ref_sys ERROR fails the run', () => {
    const r = run(acceptedFile('# nothing accepted\n'));
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::advisor ERROR security/rls_disabled_in_public x1');
  });

  it('matches the exact cache_key only, not a prefix or a pattern', () => {
    expect(run(acceptedFile('rls_disabled_in_public_public # too broad\n')).status).toBe(1);
    expect(run(acceptedFile('rls_disabled_in_public_public_.* # a pattern\n')).status).toBe(1);
    expect(run(acceptedFile('RLS_DISABLED_IN_PUBLIC_PUBLIC_SPATIAL_REF_SYS # case\n')).status).toBe(1);
  });

  it('warns, without failing, on an entry the advisor no longer reports', () => {
    const r = run(
      acceptedFile(
        'rls_disabled_in_public_public_spatial_ref_sys # postgis\nrls_disabled_in_public_public_gone_table # fixed since\n',
      ),
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('::warning::stale accepted entry (not in any response): rls_disabled_in_public_public_gone_table');
  });

  it('rejects an entry without a justification, and duplicates', () => {
    const r = run(acceptedFile('rls_disabled_in_public_public_spatial_ref_sys\n'));
    expect(r.status).toBe(1);
    expect(r.out).toContain('needs a "# justification"');
    const d = run(acceptedFile('a # x\na # y\n'));
    expect(d.status).toBe(1);
    expect(d.out).toContain('duplicate');
  });

  it('fails on a response that is not {"lints": [...]}', () => {
    writeFileSync(join(tmp, 'odd.json'), JSON.stringify({ message: 'moved' }));
    const res = spawnSync(
      'python3',
      [SCRIPT, '--accepted', ACCEPTED, `security=${join(tmp, 'odd.json')}`, `performance=${join(FIX, 'performance.json')}`],
      { encoding: 'utf8' },
    );
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("Unexpected advisors/security response shape (keys: ['message'])");
  });
});

describe('db-advisor-smoke.yml wiring', () => {
  it('runs the script with the checked-in accepted list', async () => {
    const { readFileSync } = await import('node:fs');
    const wf = readFileSync(join(ROOT, '.github/workflows/db-advisor-smoke.yml'), 'utf8');
    expect(wf).toContain('python3 scripts/advisor-summary.py');
    expect(wf).toContain('--accepted .github/advisor-accepted.txt');
  });
});

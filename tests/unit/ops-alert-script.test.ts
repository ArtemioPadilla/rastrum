/**
 * scripts/ops-alert.sh driven against a fake `gh` that serves fixtures and
 * records every call, so the alert logic is exercised without touching
 * GitHub. Also guards the watched list: a renamed workflow silently drops
 * out of `workflow_run.workflows`, so every watched name must still be the
 * `name:` of a workflow file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/ops-alert.sh');
const WORKFLOWS = join(ROOT, '.github/workflows');

const hasTools = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v jq >/dev/null']);
    return true;
  } catch {
    return false;
  }
})();

const FAKE_GH = `#!/usr/bin/env bash
args="$*"
printf '%s\\n' "\${args//$'\\n'/⏎}" >> "$FAKE/calls.log"
case "$args" in
  *rerun-failed-jobs*) exit "\${FAKE_RERUN_EXIT:-0}" ;;
  "api repos/o/r/issues?labels=ops-alert&state=open&per_page=100")
    # The first FAKE_BAD_READS answers are an API error, as gh prints one.
    n=$(cat "$FAKE/bad-reads" 2>/dev/null || echo 0)
    if [ "$n" -lt "\${FAKE_BAD_READS:-0}" ]; then
      echo $((n + 1)) > "$FAKE/bad-reads"
      echo '{"message":"Server Error","status":"502"}'; exit 1
    fi
    cat "$FAKE/issues.json" ;;
  "api repos/o/r/issues/"*" --jq .comments") echo 3 ;;
  "api repos/o/r/actions/workflows?per_page=100") cat "$FAKE/workflows.json" ;;
  "api repos/o/r/actions/workflows/"*"/runs?"*)
    id=\${args#api repos/o/r/actions/workflows/}; id=\${id%%/*}
    cat "$FAKE/runs-$id.json" ;;
  "api repos/o/r/actions/runs/"*"/jobs?per_page=100") cat "$FAKE/jobs.json" 2>/dev/null || echo '{}' ;;
  "api repos/o/r/check-runs/"*"/annotations?per_page=100")
    id=\${args#api repos/o/r/check-runs/}; id=\${id%%/*}
    [ -n "\${FAKE_ANNOTATIONS_FAIL:-}" ] && exit 1
    cat "$FAKE/annotations-$id.json" 2>/dev/null || echo '[]' ;;
  *) echo '{}' ;;
esac
`;

let fake: string;

function run(mode: 'event' | 'reconcile', env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, mode], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: `${fake}:${process.env.PATH}`,
      FAKE: fake,
      REPO: 'o/r',
      GH_READ_DELAYS: '0 0 0',
      ...env,
    },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(join(fake, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    /* no calls */
  }
  return { status: res.status, out: res.stdout + res.stderr, calls };
}

function issues(list: Array<{ number: number; title: string }>) {
  writeFileSync(join(fake, 'issues.json'), JSON.stringify(list));
}

const writes = (calls: string[]) => calls.filter((c) => / -X (POST|PATCH) /.test(` ${c}`));

describe.skipIf(!hasTools)('scripts/ops-alert.sh', () => {
  beforeEach(() => {
    fake = mkdtempSync(join(tmpdir(), 'ops-alert-'));
    writeFileSync(join(fake, 'gh'), FAKE_GH, { mode: 0o755 });
    issues([]);
  });
  afterEach(() => rmSync(fake, { recursive: true, force: true }));

  const failure = (name: string, attempt = '1') => ({
    WF_NAME: name,
    CONCLUSION: 'failure',
    RUN_ID: '42',
    RUN_ATTEMPT: attempt,
    RUN_URL: 'https://example.test/run/42',
    RUN_EVENT: 'schedule',
    HEAD_SHA: 'abcdef1234567',
  });

  describe('event', () => {
    it('re-runs a read-only workflow once instead of alerting on its first failure', () => {
      const r = run('event', failure('Nightly Smoke Test'));
      expect(r.status).toBe(0);
      expect(writes(r.calls)).toEqual(['api -X POST repos/o/r/actions/runs/42/rerun-failed-jobs']);
    });

    it('alerts when the re-run fails too', () => {
      const r = run('event', failure('Nightly Smoke Test', '2'));
      expect(r.status).toBe(0);
      const w = writes(r.calls);
      expect(w).toHaveLength(1);
      expect(w[0]).toContain('-X POST repos/o/r/issues -f title=ops-alert: Nightly Smoke Test');
    });

    it('never re-runs a deploy', () => {
      const r = run('event', failure('Deploy to GitHub Pages'));
      const w = writes(r.calls);
      expect(w.some((c) => c.includes('rerun'))).toBe(false);
      expect(w[0]).toContain('title=ops-alert: Deploy to GitHub Pages');
    });

    it('does not re-run a workflow that already has an open alert', () => {
      issues([{ number: 7, title: 'ops-alert: Nightly Smoke Test' }]);
      const r = run('event', failure('Nightly Smoke Test'));
      const w = writes(r.calls);
      expect(w).toHaveLength(1);
      expect(w[0]).toContain('repos/o/r/issues/7/comments');
      expect(w[0]).toContain('Consecutive failure #5');
    });

    it('alerts at once when GitHub refuses the re-run', () => {
      const r = run('event', { ...failure('CodeQL'), FAKE_RERUN_EXIT: '1' });
      expect(r.status).toBe(0);
      expect(writes(r.calls).at(-1)).toContain('title=ops-alert: CodeQL');
    });

    it('closes the open alert on a green run', () => {
      issues([{ number: 9, title: 'ops-alert: db-apply' }]);
      const r = run('event', { ...failure('db-apply'), CONCLUSION: 'success' });
      expect(writes(r.calls)).toEqual([
        expect.stringContaining('repos/o/r/issues/9/comments'),
        'api -X PATCH repos/o/r/issues/9 -f state=closed -f state_reason=completed',
      ]);
    });

    it('names what a failed deploy left undeployed, in the issue and in later comments', () => {
      writeFileSync(join(fake, 'jobs.json'), JSON.stringify({ jobs: [{ id: 501 }, { id: 502 }] }));
      writeFileSync(join(fake, 'annotations-502.json'), JSON.stringify([
        { title: 'deploy failed', message: 'identify' },
        { title: 'Undeployed', message: '2 of 3 functions: identify api <b>x</b> `y`' },
      ]));
      const r = run('event', failure('Deploy Supabase Edge Functions'));
      const w = writes(r.calls);
      expect(w).toHaveLength(1);
      expect(w[0]).toContain('- Not deployed: 2 of 3 functions: identify api bxb y');
      expect(w[0]).not.toContain('deploy failed');

      issues([{ number: 4, title: 'ops-alert: Deploy Supabase Edge Functions' }]);
      const again = writes(run('event', failure('Deploy Supabase Edge Functions')).calls);
      expect(again.at(-1)).toContain('repos/o/r/issues/4/comments');
      expect(again.at(-1)).toContain('Not deployed: 2 of 3 functions: identify api');
    });

    it('still alerts when the annotations cannot be read', () => {
      writeFileSync(join(fake, 'jobs.json'), JSON.stringify({ jobs: [{ id: 501 }] }));
      const r = run('event', { ...failure('Deploy Supabase Edge Functions'), FAKE_ANNOTATIONS_FAIL: '1' });
      expect(r.status, r.out).toBe(0);
      expect(writes(r.calls)[0]).toContain('title=ops-alert: Deploy Supabase Edge Functions');
    });

    it('adds no line when the run has no Undeployed annotation', () => {
      const r = run('event', failure('Deploy to GitHub Pages'));
      expect(writes(r.calls)[0]).not.toContain('Not deployed');
    });

    it('still alerts when GitHub answers the first reads with an error', () => {
      const r = run('event', { ...failure('db-apply (push)'), FAKE_BAD_READS: '3' });
      expect(r.status).toBe(0);
      expect(writes(r.calls)).toHaveLength(1);
      expect(writes(r.calls)[0]).toContain('title=ops-alert: db-apply (push)');
    });

    it('fails, writing nothing, when the open alerts can never be read', () => {
      const r = run('event', { ...failure('db-apply (push)'), FAKE_BAD_READS: '99' });
      expect(r.status).not.toBe(0);
      expect(writes(r.calls)).toHaveLength(0);
      expect(r.out).toContain('GitHub API read failed after every retry');
    });

    it('does nothing on a green run with no alert open', () => {
      const r = run('event', { ...failure('db-apply'), CONCLUSION: 'success' });
      expect(writes(r.calls)).toEqual([]);
    });
  });

  describe('reconcile', () => {
    const old = '2026-01-01T00:00:00Z';
    const runOf = (conclusion: string | null, status = 'completed', updated_at = old) => ({
      event: 'schedule',
      status,
      conclusion,
      updated_at,
      html_url: `https://example.test/${conclusion}`,
      head_sha: 'abcdef1234567',
    });

    beforeEach(() => {
      const wf = join(fake, 'ops-alert.yml');
      writeFileSync(
        wf,
        [
          'on:',
          '  workflow_run:',
          '    workflows:',
          '      - Broken',
          '      - Healed',
          '      - Running',
          '      - Fresh',
          '      - Renamed away',
          '      - Cancelled last',
          '    types: [completed]',
        ].join('\n'),
      );
      writeFileSync(
        join(fake, 'workflows.json'),
        JSON.stringify({
          workflows: [
            { id: 1, name: 'Broken' },
            { id: 2, name: 'Healed' },
            { id: 3, name: 'Running' },
            { id: 4, name: 'Fresh' },
            { id: 6, name: 'Cancelled last' },
          ],
        }),
      );
      const runs = (list: unknown[]) => JSON.stringify({ workflow_runs: list });
      writeFileSync(join(fake, 'runs-1.json'), runs([runOf('failure')]));
      writeFileSync(join(fake, 'runs-2.json'), runs([runOf('success')]));
      writeFileSync(join(fake, 'runs-3.json'), runs([runOf(null, 'in_progress'), runOf('failure')]));
      writeFileSync(
        join(fake, 'runs-4.json'),
        runs([runOf('failure', 'completed', new Date().toISOString().replace(/\.\d+Z$/, 'Z'))]),
      );
      writeFileSync(
        join(fake, 'runs-6.json'),
        runs([runOf('cancelled'), { ...runOf('failure'), event: 'pull_request' }, runOf('timed_out')]),
      );
      issues([{ number: 11, title: 'ops-alert: Healed' }]);
    });

    it('opens, closes and skips the right workflows', () => {
      const r = run('reconcile', { WORKFLOW_FILE: join(fake, 'ops-alert.yml') });
      expect(r.status).toBe(0);
      const w = writes(r.calls);
      const opened = w.filter((c) => c.includes('-X POST repos/o/r/issues -f title='));
      expect(opened.map((c) => c.match(/title=ops-alert: (.+?) -f body=/)?.[1])).toEqual([
        'Broken',
        'Cancelled last',
      ]);
      expect(opened[1]).toContain('`timed_out`');
      expect(opened[0]).toContain('Opened by the 6-hourly reconcile');
      expect(w).toContain('api -X PATCH repos/o/r/issues/11 -f state=closed -f state_reason=completed');
      expect(w.some((c) => /Running|Fresh/.test(c))).toBe(false);
      expect(r.out).toContain('no workflow has that name');
    });
  });
});

describe('ops-alert watched list', () => {
  const yml = readFileSync(join(WORKFLOWS, 'ops-alert.yml'), 'utf8');
  const block = yml.slice(yml.indexOf('    workflows:\n'), yml.indexOf('    types:'));
  const watched = [...block.matchAll(/^ {6}- (.+)$/gm)].map((m) => m[1]);
  const names = readdirSync(WORKFLOWS)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => readFileSync(join(WORKFLOWS, f), 'utf8').match(/^name:\s*(.+)$/m)?.[1].trim());

  it('only watches workflows that exist under that exact name', () => {
    expect(watched.length).toBeGreaterThanOrEqual(10);
    expect(watched.filter((w) => !names.includes(w))).toEqual([]);
  });

  it('only re-runs watched, read-only workflows', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const safe = src.match(/RERUN_SAFE='([^']+)'/)?.[1].split('\n') ?? [];
    expect(safe.length).toBeGreaterThan(0);
    expect(safe.filter((s) => !watched.includes(s))).toEqual([]);
    // Never anything that deploys, writes, mails or bills. Ops heartbeat may
    // be re-run: its jobs are SELECT-only queries (scripts/sql/heartbeat-*),
    // GET/OPTIONS probes and RDAP lookups, and a real failure fails again
    // on the re-run, so the alert is delayed by one attempt, never lost.
    expect(safe.filter((s) => /deploy|db-apply|vision|protected areas|enrich/i.test(s))).toEqual([]);
  });

  it('the runbook names the same re-run-safe workflows as the script', () => {
    const src = readFileSync(join(ROOT, 'scripts/ops-alert.sh'), 'utf8');
    const safe = src.match(/RERUN_SAFE='([^']+)'/)?.[1].split('\n') ?? [];
    const runbook = readFileSync(join(ROOT, 'docs/runbooks/ops-alerts.md'), 'utf8');
    const listed = runbook.match(/`RERUN_SAFE` in the script: ([^\n]+?)\) first get/)?.[1] ?? '';
    expect(safe).toContain('Ops heartbeat');
    for (const name of safe) expect(listed, name).toContain(name);
    expect(listed.split(', ').length).toBe(safe.length);
  });
});

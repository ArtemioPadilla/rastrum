/**
 * Scheduled jobs prove their result instead of trusting an exit code
 * (docs/silent-failure-patterns.md). Each check runs the real script or the
 * workflow's own step against fixtures.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const hasJq = (() => {
  try { execFileSync('bash', ['-c', 'command -v jq >/dev/null']); return true; } catch { return false; }
})();

/** The `run: |` block of the step named `name`, dedented. */
function stepRun(workflow: string, name: string): string {
  const lines = readFileSync(join(ROOT, '.github/workflows', workflow), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`step ${name} not found in ${workflow}`);
  const runAt = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const body: string[] = [];
  let indent = -1;
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() === '') { body.push(''); continue; }
    const n = l.length - l.trimStart().length;
    if (indent < 0) indent = n;
    if (n < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

describe.skipIf(!hasJq)('enrich-taxa: a 200 must carry a result', () => {
  const verdict = (body: string) => {
    const r = spawnSync('bash', [join(ROOT, 'scripts/enrich-taxa-verdict.sh')], { input: body, encoding: 'utf8' });
    return { status: r.status, out: r.stdout };
  };

  it('passes a batch that enriched taxa, or had nothing to do', () => {
    expect(verdict('{"ok":true,"attempted":250,"enriched":12,"elapsed_ms":9}')).toMatchObject({ status: 0 });
    expect(verdict('{"ok":true,"attempted":0,"enriched":0}')).toMatchObject({ status: 0 });
    expect(verdict('{"ok":true,"attempted":5,"enriched":0}')).toMatchObject({ status: 0 });
  });

  it('fails a batch that enriched none and heard back from GBIF for none', () => {
    const r = verdict('{"ok":true,"attempted":250,"enriched":0,"errors":["GBIF unavailable for A b","update failed"]}');
    expect(r.status).toBe(1);
    expect(r.out).toContain('attempted 250 taxa, enriched none, and GBIF answered none');
    expect(verdict('{"ok":true,"attempted":250,"enriched":0}')).toMatchObject({ status: 1 });
  });

  it('passes a batch where GBIF answered but had nothing new', () => {
    const r = verdict('{"ok":true,"attempted":12,"enriched":0,"errors":["nothing found for A b","GBIF unavailable for C d"]}');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('(1 answered with nothing new)');
  });

  it('fails without ok or counts, or on a body that is not JSON', () => {
    expect(verdict('{"ok":false,"error":"x"}')).toMatchObject({ status: 1 });
    expect(verdict('{"ok":false}').out).toContain('ok=false');
    expect(verdict('{"ok":true}').out).toContain('did not report its counts');
    expect(verdict('{"ok":true,"attempted":"many","enriched":1}')).toMatchObject({ status: 1 });
    expect(verdict('<html>gateway</html>')).toMatchObject({ status: 1 });
  });

  it('the workflow runs the verdict after a 200 and no longer prints the body', () => {
    const run = stepRun('enrich-taxa.yml', 'Invoke enrich-taxon Edge Function');
    expect(run).toContain('bash scripts/enrich-taxa-verdict.sh');
    expect(run.indexOf('if [ "$status" != "200" ]')).toBeLessThan(run.indexOf('enrich-taxa-verdict.sh'));
    expect(run).not.toMatch(/echo "\$body"/);
    expect(readFileSync(join(ROOT, '.github/workflows/enrich-taxa.yml'), 'utf8')).toContain('sparse-checkout: scripts/enrich-taxa-verdict.sh');
  });
});

describe.skipIf(!hasJq)('keepalive: reads the states back', () => {
  let fake: string;
  beforeEach(() => { fake = mkdtempSync(join(tmpdir(), 'keepalive-')); });
  afterEach(() => rmSync(fake, { recursive: true, force: true }));

  // First list: before enabling; second list: what GitHub says afterwards.
  function run(before: object[], after: object[]) {
    writeFileSync(join(fake, 'before.json'), JSON.stringify({ workflows: before }));
    writeFileSync(join(fake, 'after.json'), JSON.stringify({ workflows: after }));
    writeFileSync(join(fake, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE/calls.log"
case "$*" in
  *"-X PUT"*) exit 0 ;;
  *"actions/workflows?per_page=100"*)
    n=$(cat "$FAKE/n" 2>/dev/null || echo 0); echo $((n+1)) > "$FAKE/n"
    f=before; [ "$n" -ge 1 ] && f=after
    jq_filter=""; prev=""
    for a in "$@"; do [ "$prev" = "--jq" ] && jq_filter="$a"; prev="$a"; done
    jq -r "$jq_filter" "$FAKE/$f.json" ;;
esac
`, { mode: 0o755 });
    const out = join(fake, 'summary');
    const r = spawnSync('bash', ['-e', '-c', stepRun('keepalive.yml', 'Re-enable every workflow')], {
      encoding: 'utf8',
      env: { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, REPO: 'o/r', GH_TOKEN: 'x', GITHUB_STEP_SUMMARY: out },
    });
    return { status: r.status, log: r.stdout + r.stderr };
  }
  const wf = (id: number, path: string, state: string) => ({ id, name: path, path: `.github/workflows/${path}`, state });

  it('passes when every workflow is active afterwards', () => {
    const r = run([wf(1, 'a.yml', 'disabled_inactivity'), wf(2, 'b.yml', 'active')], [wf(1, 'a.yml', 'active'), wf(2, 'b.yml', 'active')]);
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain('All workflows active');
  });

  it('fails, by path, when an enable did not take', () => {
    const r = run([wf(1, 'a.yml', 'disabled_inactivity')], [wf(1, 'a.yml', 'disabled_inactivity')]);
    expect(r.status).not.toBe(0);
    expect(r.log).toContain('::error::still disabled after re-enabling: .github/workflows/a.yml');
  });

  it('accepts the billed workflow kept off on purpose', () => {
    const v = wf(3, 'vision-providers-smoke.yml', 'disabled_inactivity');
    const r = run([v], [v]);
    expect(r.status, r.log).toBe(0);
  });
});

describe('cron jobs that ran but left no result', () => {
  const sql = readFileSync(join(ROOT, 'scripts/sql/heartbeat-stale-artefacts.sql'), 'utf8');
  const jobs = [...sql.matchAll(/^\s+\('([a-z0-9_-]+)',/gm)].map((m) => m[1]);
  const scheduled = readFileSync(join(ROOT, 'docs/specs/infra/cron-schedules.sql'), 'utf8')
    + readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');

  it('every job the check names is still scheduled under that name', () => {
    expect(jobs.length).toBeGreaterThanOrEqual(9);
    for (const j of jobs) expect(scheduled, j).toMatch(new RegExp(`cron\\.schedule\\(\\s*'${j}'`));
  });

  it('ops-heartbeat runs it and reports what it finds', () => {
    const run = stepRun('ops-heartbeat.yml', 'Check cron, pg_net and function_errors');
    expect(run).toContain('stale=$(qf scripts/sql/heartbeat-stale-artefacts.sql)');
    expect(run).toMatch(/report "Scheduled jobs that ran but left no fresh result[^"]*" "\$stale"/);
  });

  it('db-validate checks the query against a fixture', () => {
    const wf = readFileSync(join(ROOT, '.github/workflows/db-validate.yml'), 'utf8');
    const job = wf.slice(wf.indexOf('\n  contracts:'));
    expect(job).toContain('tests/sql/heartbeat-stale-artefacts-fixture.sql');
    expect(job).toContain('want="admin-health-digest-weekly enrich-environment-nightly gc_orphan_media plantnet-quota-daily refresh-taxon-rarity-nightly retention-sweep-nightly"');
  });
});

describe('each side watches the other', () => {
  const run = stepRun('ops-heartbeat.yml', 'Check cron, pg_net and function_errors');
  const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
  const cron = readFileSync(join(ROOT, 'docs/specs/infra/cron-schedules.sql'), 'utf8');

  it('ops-heartbeat writes its job_heartbeats row after every check, before it exits', () => {
    const write = run.indexOf("VALUES ('ops-heartbeat', now()");
    expect(write).toBeGreaterThan(run.lastIndexOf('report "'));
    expect(write).toBeLessThan(run.lastIndexOf('exit "$status"'));
    expect(run).toContain('ON CONFLICT (job) DO UPDATE');
  });

  it('pg_cron checks that row daily with the function the SQL tests exercise', () => {
    expect(cron).toMatch(/cron\.schedule\(\s*'github-scheduler-watch-daily',\s*'\d+ \d+ \* \* \*',\s*\$\$ SELECT public\.check_github_scheduler_heartbeat\(\); \$\$/);
    expect(schema).toContain('CREATE OR REPLACE FUNCTION public.check_github_scheduler_heartbeat(');
  });
});

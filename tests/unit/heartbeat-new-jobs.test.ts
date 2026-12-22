/**
 * scripts/heartbeat-new-jobs.sh: a daily cron job that has never run is
 * reported by ops-heartbeat only once it has been scheduled for 26 h, using
 * the commit that added it as "scheduled since". Run against a throwaway
 * git repo with commits at fixed dates.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/heartbeat-new-jobs.sh');
const HOUR = 3600;
const NOW = Date.parse('2026-12-22T12:00:00Z') / 1000;

let repo: string;

function commit(dir: string, file: string, body: string, epoch: number) {
  mkdirSync(join(dir, 'docs/specs/infra'), { recursive: true });
  writeFileSync(join(dir, 'docs/specs/infra', file), body);
  const date = new Date(epoch * 1000).toISOString();
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  execFileSync('git', ['add', '-A'], { cwd: dir, env });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-qm', file], { cwd: dir, env });
}

function schedule(...names: string[]): string {
  return names.map((n) => `PERFORM cron.schedule(\n    '${n}',\n    '41 4 * * *',\n    $$ SELECT 1; $$\n  );\n`).join('');
}

function run(input: string, cwd = repo) {
  const r = spawnSync('bash', [SCRIPT], {
    cwd, input, encoding: 'utf8', env: { ...process.env, HEARTBEAT_NOW: String(NOW) },
  });
  return { status: r.status, out: r.stdout.trim().split('\n').filter(Boolean), err: r.stderr };
}

const never = (name: string) => `${name}  [41 4 * * *]  last run: none in 14 d`;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'hb-new-jobs-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  commit(repo, 'cron-schedules.sql', schedule('old-daily', 'readded-daily'), NOW - 30 * 24 * HOUR);
  commit(repo, 'cron-schedules.sql', schedule('old-daily'), NOW - 20 * 24 * HOUR);
  commit(repo, 'supabase-schema.sql', schedule('schema-daily'), NOW - 40 * HOUR);
  commit(repo, 'cron-schedules.sql', schedule('old-daily', 'old-daily-2'), NOW - 27 * HOUR);
  // Added at 06:50 for 04:41: its first run is tomorrow.
  commit(repo, 'cron-schedules.sql', schedule('old-daily', 'old-daily-2', 'research-grade-recheck-daily'), NOW - 5 * HOUR);
  commit(repo, 'cron-schedules.sql', schedule('old-daily', 'old-daily-2', 'research-grade-recheck-daily', 'readded-daily'), NOW - 3 * HOUR);
  commit(repo, 'supabase-schema.sql', schedule('schema-daily', 'schema-new'), NOW - 2 * HOUR);
  // Scheduled 25 h ago: a daily job may first be due up to 24 h later, plus 2 h of margin.
  commit(repo, 'supabase-schema.sql', schedule('schema-daily', 'schema-new', 'edge-daily'), NOW - 25 * HOUR);
});

afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

describe('heartbeat-new-jobs.sh', () => {
  it('keeps a job added a few hours ago quiet, with a notice', () => {
    const r = run(never('research-grade-recheck-daily'));
    expect(r.status).toBe(0);
    expect(r.out).toEqual([]);
    expect(r.err).toContain('::notice::research-grade-recheck-daily is new (scheduled 2026-12-22 07:00 UTC)');
  });

  it('keeps a job quiet until 26 h after it was added', () => {
    expect(run(never('edge-daily')).out).toEqual([]);
  });

  it('reports a job that has never run 27 h after it was added', () => {
    expect(run(never('old-daily-2')).out).toEqual([never('old-daily-2')]);
  });

  it('dates a job from the commit that first added it, in either schema file', () => {
    expect(run(never('schema-daily')).out).toEqual([never('schema-daily')]);
    expect(run(never('old-daily')).out).toEqual([never('old-daily')]);
    expect(run(never('schema-new')).out).toEqual([]);
  });

  it('reports a job removed and re-added: errs towards reporting', () => {
    expect(run(never('readded-daily')).out).toEqual([never('readded-daily')]);
  });

  it('reports a job that is in no schema file', () => {
    expect(run(never('made-by-hand')).out).toEqual([never('made-by-hand')]);
  });

  it('does not take a longer name for the job', () => {
    expect(run(never('research-grade-recheck')).out).toEqual([never('research-grade-recheck')]);
  });

  it('passes through a new job that did run once, then stalled', () => {
    const ran = 'research-grade-recheck-daily  [41 4 * * *]  last run: 2026-12-20 04:41 UTC failed';
    expect(run(ran).out).toEqual([ran]);
  });

  it('filters a mixed report line by line', () => {
    const r = run([never('old-daily-2'), never('research-grade-recheck-daily'), never('made-by-hand'), ''].join('\n'));
    expect(r.out).toEqual([never('old-daily-2'), never('made-by-hand')]);
  });

  it('prints nothing for an empty report', () => {
    expect(run('')).toEqual({ status: 0, out: [], err: '' });
  });

  it('refuses a shallow clone, where every job would look new', () => {
    const shallow = mkdtempSync(join(tmpdir(), 'hb-shallow-'));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
      const r = run(never('old-daily'), shallow);
      expect(r.status).not.toBe(0);
      expect(r.err).toContain('fetch-depth: 0');
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });
});

describe('ops-heartbeat wiring', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/ops-heartbeat.yml'), 'utf8');

  it('pipes the stalled-jobs report through the filter', () => {
    expect(wf).toMatch(/qf scripts\/sql\/heartbeat-stalled-jobs\.sql \| scripts\/heartbeat-new-jobs\.sh/);
  });

  it('checks out the whole history for it', () => {
    const heartbeat = wf.slice(wf.indexOf('  heartbeat:'), wf.indexOf('  deployed-site:'));
    expect(heartbeat).toMatch(/fetch-depth: 0/);
  });
});

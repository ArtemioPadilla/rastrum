/**
 * The ops-heartbeat function_errors queries, run against a throwaway
 * Postgres cluster with fixture rows (skipped where no Postgres binaries
 * are installed; GitHub's ubuntu runners have them).
 *
 * Since #1242 daily monitors and one-off failures write a single row, which
 * the old burst-only rule (>= 5 per function/code in 6 h) never reported.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SINGLE = join(ROOT, 'scripts/sql/heartbeat-fn-errors-single.sql');
const BURST = join(ROOT, 'scripts/sql/heartbeat-fn-errors-burst.sql');
const STALLED = join(ROOT, 'scripts/sql/heartbeat-stalled-jobs.sql');

function pgBin(): string | null {
  const base = '/usr/lib/postgresql';
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).sort((a, b) => Number(b) - Number(a));
  for (const v of versions) {
    const bin = join(base, v, 'bin');
    if (existsSync(join(bin, 'initdb')) && existsSync(join(bin, 'pg_ctl'))) return bin;
  }
  return null;
}

const bin = pgBin();
const isRoot = process.getuid?.() === 0;
const asPostgres = (() => {
  if (!isRoot) return false;
  try {
    execFileSync('id', ['postgres'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const available = !!bin && (!isRoot || asPostgres);

let dir = '';
const PORT = String(54000 + Math.floor(Math.random() * 900));

// beforeAll starts a whole cluster. It takes ~0.6 s on an idle machine, but
// it once ran past vitest's default 10 s hook timeout on a loaded CI runner
// (the suite runs twice there, the second time under coverage). Phases are
// timed to stderr so a slow run shows where the time went.
const STARTUP_TIMEOUT_MS = 60_000;
const timings: string[] = [];
function timed<T>(label: string, fn: () => T): T {
  const t0 = Date.now();
  try {
    return fn();
  } finally {
    timings.push(`${label} ${Date.now() - t0} ms`);
  }
}

function server(cmd: string, args: string[]) {
  const full = join(bin!, cmd);
  const res = asPostgres
    ? spawnSync('runuser', ['-u', 'postgres', '--', full, ...args], { encoding: 'utf8' })
    : spawnSync(full, args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} failed: ${res.stderr}`);
}

function psql(args: string[]): string {
  const res = spawnSync('psql', ['-h', dir, '-p', PORT, '-U', 'postgres', '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`psql failed: ${res.stderr}`);
  return res.stdout.trim();
}

const lines = (out: string) => (out ? out.split('\n') : []);

describe.skipIf(!available)('ops-heartbeat function_errors queries', () => {
  beforeAll(() => {
    const t0 = Date.now();
    dir = mkdtempSync(join(tmpdir(), 'hb-pg-'));
    if (asPostgres) {
      const pw = execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim();
      const gid = execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim();
      chownSync(dir, Number(pw), Number(gid));
    }
    // -N: skip fsync of the new cluster; it is thrown away after the test.
    timed('initdb', () => server('initdb', ['-N', '--no-instructions', '-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust']));
    // -l: the server must not inherit our stdout, or spawnSync waits forever.
    // -w polls until the server accepts connections; -t bounds that poll
    // below the hook timeout so a stuck start fails with pg_ctl's message.
    // Unix socket in a private dir only, so the port cannot collide.
    timed('pg_ctl start', () =>
      server('pg_ctl', [
        '-D',
        join(dir, 'data'),
        '-l',
        join(dir, 'server.log'),
        '-o',
        `-k ${dir} -p ${PORT} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        '-w',
        '-t',
        '50',
        'start',
      ]),
    );
    timed('fixtures', () => psql([
      '-c',
      `CREATE TABLE public.function_errors (
         function_name text NOT NULL, code text NOT NULL,
         context jsonb NOT NULL DEFAULT '{}'::jsonb, error_message text,
         created_at timestamptz NOT NULL DEFAULT now(), acknowledged_at timestamptz);
       INSERT INTO public.function_errors (function_name, code, context, error_message, created_at, acknowledged_at) VALUES
         ('plantnet-monitor', 'plantnet_quota_low', '{"severity":"warn"}', 'secret-ish detail', now() - interval '1 hour', NULL),
         ('identify', 'unhandled_exception', '{"severity":"error"}', 'boom', now() - interval '2 hours', NULL),
         ('report', 'operator_email_failed', '{"severity":"error"}', 'resend 500', now() - interval '3 hours', now()),
         ('weekly-digest', 'digest_send_failed', '{"severity":"error"}', 'x', now() - interval '25 hours', NULL),
         ('plantnet-monitor', 'plantnet_usage_unparsed', '{"severity":"warn"}', 'x', now() - interval '10 hours', NULL),
         ('react', 'rate_limited', '{}', 'x', now() - interval '1 hour', NULL),
         ('react', 'rate_limited', '{}', 'x', now() - interval '1 hour', NULL),
         ('react', 'rate_limited', '{}', 'x', now() - interval '1 hour', NULL),
         ('react', 'rate_limited', '{}', 'x', now() - interval '1 hour', NULL),
         ('react', 'rate_limited', '{"severity":"warn"}', 'x', now() - interval '1 hour', NULL),
         ('follow', 'rate_limited', '{}', 'x', now() - interval '1 hour', NULL),
         ('identify', 'unhandled_exception', '{"severity":"error"}', 'x', now() - interval '1 hour', NULL),
         ('follow', 'unhandled_exception', '{"severity":"error"}', 'TypeError: private detail', now() - interval '1 hour', NULL),
         ('react', 'unhandled_exception', '{"severity":"error"}', 'Maria Lopez: private detail', now() - interval '1 hour', NULL),
         ('plantnet-monitor', 'plantnet_usage_unparsed', '{"severity":"error","reason":"wrong_day"}', 'x', now() - interval '2 hours', NULL),
         ('plantnet-monitor', 'plantnet_usage_unparsed', '{"severity":"error","reason":"Leaked Body: 5000 left"}', 'x', now() - interval '3 hours', NULL);`,
    ]));
    // A stand-in for pg_cron's two tables (only the columns the query reads),
    // replaying 2026-12-20: every job recreated with a new jobid, and #1239
    // edited each command (added timeout_milliseconds) after the last run.
    const oldCmd = (fn: string) =>
      `SELECT net.http_post(url := 'https://x.supabase.co/functions/v1/${fn}', headers := '{}'::jsonb, body := '{}'::jsonb);`;
    const newCmd = (fn: string) =>
      `SELECT net.http_post(\n  url := 'https://x.supabase.co/functions/v1/${fn}',\n  headers := '{}'::jsonb,\n  body := '{}'::jsonb,\n  timeout_milliseconds := 120000\n);`;
    const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
    timed('cron fixtures', () =>
      psql([
        '-c',
        `CREATE SCHEMA cron;
         CREATE TABLE cron.job (jobid bigint, jobname text, schedule text, command text, active boolean);
         CREATE TABLE cron.job_run_details (jobid bigint, command text, status text, start_time timestamptz);
         INSERT INTO cron.job VALUES
           (101, 'plantnet-quota-daily', '55 * * * *', ${q(newCmd('plantnet-monitor'))}, true),
           (102, 'refresh-sql-nightly', '0 3 * * *', ${q('SELECT  public.refresh_x();')}, true),
           (103, 'never-ran-nightly', '0 4 * * *', ${q(newCmd('never-ran'))}, true),
           (104, 'moved-target-nightly', '0 5 * * *', ${q(newCmd('new-function'))}, true),
           (105, 'weekly-job', '0 9 * * 1', ${q(newCmd('weekly'))}, true),
           (106, 'paused-nightly', '0 6 * * *', ${q(newCmd('paused'))}, false),
           (107, 'really-stalled-nightly', '0 7 * * *', ${q(newCmd('stalled'))}, true),
           (108, 'quiet-for-weeks-nightly', '0 8 * * *', ${q(newCmd('gone-quiet'))}, true);
         INSERT INTO cron.job_run_details VALUES
           (11, ${q(oldCmd('plantnet-monitor'))}, 'succeeded', now() - interval '13 hours'),
           (12, ${q('SELECT public.refresh_x();')}, 'succeeded', now() - interval '20 hours'),
           (14, ${q(oldCmd('old-function'))}, 'succeeded', now() - interval '2 hours'),
           (17, ${q(oldCmd('stalled'))}, 'failed', date_trunc('minute', now() - interval '3 days')),
           (18, ${q(oldCmd('gone-quiet'))}, 'succeeded', now() - interval '20 days');`,
      ]),
    );
    process.stderr.write(`[heartbeat-function-errors] startup ${Date.now() - t0} ms (${timings.join(', ')})\n`);
  }, STARTUP_TIMEOUT_MS);

  afterAll(() => {
    if (dir) {
      try {
        server('pg_ctl', ['-D', join(dir, 'data'), '-m', 'immediate', 'stop']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it('single-row rule: one unacknowledged error or monitored code in 24 h is enough (late runs leave no gap)', () => {
    expect(lines(psql(['-f', SINGLE]))).toEqual([
      'identify/unhandled_exception x2',
      // no reason + a reason that is not an enum token: grouped, reason not shown
      'plantnet-monitor/plantnet_usage_unparsed x2',
      'follow/unhandled_exception(type=TypeError) x1',
      'plantnet-monitor/plantnet_quota_low x1',
      'plantnet-monitor/plantnet_usage_unparsed(reason=wrong_day) x1',
      'react/unhandled_exception x1',
    ]);
  });

  it('shows the class of an unhandled error, never its message', () => {
    const out = psql(['-f', SINGLE]);
    expect(out).toContain('(type=TypeError)');
    expect(out).not.toMatch(/Maria|private detail/);
  });

  it('shows a reason only when it is a fixed enum token, never free text', () => {
    const out = psql(['-f', SINGLE]);
    expect(out).toContain('(reason=wrong_day)');
    expect(out).not.toMatch(/Leaked|Body|5000/);
    expect(out.match(/\(reason=/g)).toHaveLength(1);
  });

  it('ignores acknowledged rows and rows older than 24 h', () => {
    const out = psql(['-f', SINGLE]);
    expect(out).not.toContain('operator_email_failed');
    expect(out).not.toContain('digest_send_failed');
  });

  it('burst rule still reports >= 5 of the other rows, once', () => {
    expect(lines(psql(['-f', BURST]))).toEqual(['react/rate_limited x5']);
  });

  it('stalled jobs: a recreated job whose command was only edited keeps its history', () => {
    const out = psql(['-f', STALLED]);
    expect(out).not.toContain('plantnet-quota-daily');
    expect(out).not.toContain('refresh-sql-nightly');
  });

  it('stalled jobs: reports never-run, retargeted and really stalled daily jobs with schedule and last run', () => {
    const out = lines(psql(['-f', STALLED]));
    expect(out).toHaveLength(4);
    expect(out[0]).toBe('moved-target-nightly  [0 5 * * *]  last run: none in 14 d');
    expect(out[1]).toBe('never-ran-nightly  [0 4 * * *]  last run: none in 14 d');
    // Runs older than the 14-day window are not read (performance), so a job
    // quiet for weeks reads like one that never ran.
    expect(out[2]).toBe('quiet-for-weeks-nightly  [0 8 * * *]  last run: none in 14 d');
    expect(out[3]).toMatch(/^really-stalled-nightly {2}\[0 7 \* \* \*\] {2}last run: \d{4}-\d\d-\d\d \d\d:\d\d UTC failed$/);
  });

  it('stalled jobs: ignores weekly and inactive jobs', () => {
    const out = psql(['-f', STALLED]);
    expect(out).not.toContain('weekly-job');
    expect(out).not.toContain('paused-nightly');
  });

  it('stalled jobs: stays fast on a large run history (production hit the statement timeout)', () => {
    // 20 daily jobs and 100k runs over ~30 days. The version that compared
    // every run with every job (a regex per row) took ~24 s on 200k rows
    // locally; this one takes well under a second. The limit is loose so a
    // loaded CI runner does not flake, but far below the old cost.
    psql([
      '-c',
      `INSERT INTO cron.job SELECT 2000 + g, 'bulk-' || g, '0 ' || (g % 24) || ' * * *',
         'SELECT net.http_post(url := ''https://x.supabase.co/functions/v1/bulk-' || g || ''', timeout_milliseconds := 120000);', true
       FROM generate_series(1, 20) g;
       INSERT INTO cron.job_run_details
       SELECT 3000 + (g % 20), 'SELECT net.http_post(url := ''https://x.supabase.co/functions/v1/bulk-' || ((g % 20) + 1) || ''');',
              'succeeded', now() - g * interval '26 seconds'
       FROM generate_series(1, 100000) g;
       ANALYZE cron.job_run_details;`,
    ]);
    const t0 = Date.now();
    const out = psql(['-f', STALLED]);
    const ms = Date.now() - t0;
    process.stderr.write(`[heartbeat-function-errors] stalled-jobs query on 100k runs: ${ms} ms\n`);
    expect(out).not.toContain('bulk-');
    expect(ms).toBeLessThan(8_000);
  }, 60_000);

  it('never prints error_message', () => {
    expect(psql(['-f', SINGLE]) + psql(['-f', BURST])).not.toMatch(/secret-ish|boom|resend 500/);
  });
});

describe('ops-heartbeat wiring', () => {
  it('runs both query files and keeps their code lists in sync', () => {
    const wf = readFileSync(join(ROOT, '.github/workflows/ops-heartbeat.yml'), 'utf8');
    expect(wf).toContain('scripts/sql/heartbeat-fn-errors-single.sql');
    expect(wf).toContain('scripts/sql/heartbeat-fn-errors-burst.sql');
    expect(wf).toContain('scripts/sql/heartbeat-stalled-jobs.sql');
    const codes = (f: string) => [...readFileSync(f, 'utf8').matchAll(/^\s+'([a-z_]+)',?$/gm)].map((m) => m[1]).sort();
    expect(codes(SINGLE).length).toBeGreaterThanOrEqual(6);
    expect(codes(BURST)).toEqual(codes(SINGLE));
  });
});

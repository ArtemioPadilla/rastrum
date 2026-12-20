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
    dir = mkdtempSync(join(tmpdir(), 'hb-pg-'));
    if (asPostgres) {
      const pw = execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim();
      const gid = execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim();
      chownSync(dir, Number(pw), Number(gid));
    }
    server('initdb', ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust']);
    // -l: the server must not inherit our stdout, or spawnSync waits forever.
    server('pg_ctl', ['-D', join(dir, 'data'), '-l', join(dir, 'server.log'), '-o', `-k ${dir} -p ${PORT} -c listen_addresses=''`, '-w', 'start']);
    psql([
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
         ('identify', 'unhandled_exception', '{"severity":"error"}', 'x', now() - interval '1 hour', NULL);`,
    ]);
  });

  afterAll(() => {
    if (dir) {
      try {
        server('pg_ctl', ['-D', join(dir, 'data'), '-m', 'immediate', 'stop']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('single-row rule: one unacknowledged error or monitored code in 24 h is enough (late runs leave no gap)', () => {
    expect(lines(psql(['-f', SINGLE]))).toEqual([
      'identify/unhandled_exception x2',
      'plantnet-monitor/plantnet_quota_low x1',
      'plantnet-monitor/plantnet_usage_unparsed x1',
    ]);
  });

  it('ignores acknowledged rows and rows older than 24 h', () => {
    const out = psql(['-f', SINGLE]);
    expect(out).not.toContain('operator_email_failed');
    expect(out).not.toContain('digest_send_failed');
  });

  it('burst rule still reports >= 5 of the other rows, once', () => {
    expect(lines(psql(['-f', BURST]))).toEqual(['react/rate_limited x5']);
  });

  it('never prints error_message', () => {
    expect(psql(['-f', SINGLE]) + psql(['-f', BURST])).not.toMatch(/secret-ish|boom|resend 500/);
  });
});

describe('ops-heartbeat wiring', () => {
  it('runs both query files and keeps their code lists in sync', () => {
    const wf = readFileSync(join(ROOT, '.github/workflows/ops-heartbeat.yml'), 'utf8');
    expect(wf).toContain('scripts/sql/heartbeat-fn-errors-single.sql');
    expect(wf).toContain('scripts/sql/heartbeat-fn-errors-burst.sql');
    const codes = (f: string) => [...readFileSync(f, 'utf8').matchAll(/^\s+'([a-z_]+)',?$/gm)].map((m) => m[1]).sort();
    expect(codes(SINGLE).length).toBeGreaterThanOrEqual(6);
    expect(codes(BURST)).toEqual(codes(SINGLE));
  });
});

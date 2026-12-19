/**
 * Cron → Edge Function auth guard.
 *
 * pg_cron fires Edge Functions through pg_net's asynchronous
 * net.http_post, so a job whose request is rejected with 401/403 still
 * shows as "succeeded" in cron.job_run_details. That hid the same bug
 * four times: weekly-digest and refresh-conservation-status read GUCs that
 * were never set, retry-unidentified sent no header at all, and
 * gc_orphan_media sends `Authorization: Bearer` while the function checks
 * X-Cron-Secret. Every scheduled call to a function that gates on
 * requireCronSecret() must send the X-Cron-Secret header.
 *
 * Runtime counterpart: .github/workflows/ops-heartbeat.yml watches
 * net._http_response for non-2xx answers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SQL_FILES = [
  'docs/specs/infra/cron-schedules.sql',
  'docs/specs/infra/supabase-schema.sql',
];

// Known violations that wait on an explicit decision. Each entry must still
// be a violation (the last test enforces that), so fixing one forces its
// removal here.
const ALLOWLIST: Record<string, string> = {
  'gc-orphan-media':
    'Fixing the header makes the first real run delete R2 blobs irreversibly; '
    + 'enable only after a GC_DRY_RUN=true pass (docs/autonomy-audit-2026-12-19.md).',
};

interface ScheduledCall {
  file: string;
  fn: string;
  sendsCronSecret: boolean;
}

function stripSqlComments(sql: string): string {
  return sql.replace(/(^|\s)--.*$/gm, '$1');
}

function scheduledCalls(): ScheduledCall[] {
  const calls: ScheduledCall[] = [];
  for (const file of SQL_FILES) {
    const sql = stripSqlComments(readFileSync(join(ROOT, file), 'utf8'));
    const segments = sql.split(/cron\.schedule\s*\(/).slice(1);
    for (const raw of segments) {
      const segment = raw.split(/cron\.(?:un)?schedule\s*\(/)[0];
      const fns = new Set<string>();
      for (const m of segment.matchAll(/\/functions\/v1\/([a-z0-9-]+)/g)) fns.add(m[1]);
      for (const m of segment.matchAll(/v_base\s*\|\|\s*'\/([a-z0-9-]+)'/g)) fns.add(m[1]);
      for (const fn of fns) {
        calls.push({ file, fn, sendsCronSecret: /X-Cron-Secret/i.test(segment) });
      }
    }
  }
  return calls;
}

function requiresCronSecret(fn: string): boolean {
  const entry = join(ROOT, 'supabase/functions', fn, 'index.ts');
  if (!existsSync(entry)) return false;
  return /requireCronSecret|x-cron-secret/i.test(readFileSync(entry, 'utf8'));
}

describe('cron → Edge Function calls send X-Cron-Secret', () => {
  const calls = scheduledCalls();

  it('finds the scheduled Edge Function calls (parser sanity)', () => {
    expect(calls.length).toBeGreaterThanOrEqual(10);
    expect(calls.map((c) => c.fn)).toContain('weekly-digest');
  });

  it('every call to a requireCronSecret() function sends the header', () => {
    const missing = calls
      .filter((c) => requiresCronSecret(c.fn) && !c.sendsCronSecret && !(c.fn in ALLOWLIST))
      .map((c) => `${c.fn} (${c.file})`);
    expect(missing).toEqual([]);
  });

  it('allowlist entries are still real violations', () => {
    const stillBroken = new Set(
      calls.filter((c) => requiresCronSecret(c.fn) && !c.sendsCronSecret).map((c) => c.fn),
    );
    for (const fn of Object.keys(ALLOWLIST)) {
      expect(stillBroken, `${fn} is fixed — remove it from ALLOWLIST`).toContain(fn);
    }
  });
});

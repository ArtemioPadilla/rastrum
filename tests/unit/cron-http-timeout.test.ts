/**
 * Every pg_cron → net.http_post call passes an explicit timeout_milliseconds.
 *
 * pg_net's default is 5 s. A cron-fired Edge Function that takes longer is
 * cut off and the job still looks green (net.http_post is async; the timeout
 * only shows in net._http_response). The first ops heartbeat counted 17
 * pg_net timeouts in 6 h with no timeout set anywhere.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SQL_FILES = [
  'docs/specs/infra/cron-schedules.sql',
  'docs/specs/infra/supabase-schema.sql',
];

function stripSqlComments(sql: string): string {
  return sql.replace(/(^|\s)--.*$/gm, '$1');
}

interface Call { file: string; job: string; hasTimeout: boolean }

function cronHttpPosts(): Call[] {
  const calls: Call[] = [];
  for (const file of SQL_FILES) {
    const sql = stripSqlComments(readFileSync(join(ROOT, file), 'utf8'));
    for (const raw of sql.split(/cron\.schedule\s*\(/).slice(1)) {
      const segment = raw.split(/cron\.(?:un)?schedule\s*\(/)[0];
      const job = segment.match(/^\s*'([^']+)'/)?.[1] ?? '?';
      for (const post of segment.split(/net\.http_post\s*\(/).slice(1)) {
        // The call's own arguments end before the next statement terminator
        // or dollar-quote close.
        const args = post.split(/\)\s*(?:;|\$)/)[0];
        calls.push({ file, job, hasTimeout: /timeout_milliseconds\s*:=/.test(args) });
      }
    }
  }
  return calls;
}

describe('cron net.http_post calls set timeout_milliseconds', () => {
  const calls = cronHttpPosts();

  it('finds the cron HTTP calls (parser sanity)', () => {
    expect(calls.length).toBeGreaterThanOrEqual(12);
    expect(calls.map((c) => c.job)).toContain('weekly-digest');
  });

  it('every call passes an explicit timeout', () => {
    expect(calls.filter((c) => !c.hasTimeout).map((c) => `${c.job} (${c.file})`)).toEqual([]);
  });
});

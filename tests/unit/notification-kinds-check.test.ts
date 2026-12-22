/**
 * Every notification kind and karma reason the code writes is allowed by
 * the CHECK constraint the schema leaves in place.
 *
 * Both CHECKs are redefined several times in supabase-schema.sql; the last
 * definition wins on every apply. A redefinition that forgets a value makes
 * that INSERT fail, and nothing notices when the caller ignores the error:
 * #1015 found karma reasons rejected for weeks, and the ban/appeal widening
 * of notifications.kind silently dropped 'vertex_token_expiring'.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCHEMA = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const CRON = readFileSync(join(ROOT, 'docs/specs/infra/cron-schedules.sql'), 'utf8');

function stripSqlComments(sql: string): string {
  return sql.replace(/(^|\s)--.*$/gm, '$1');
}

/** Values of the LAST `<constraint> CHECK (<column> IN (...))` in the schema. */
function lastCheckValues(constraint: string, column: string): Set<string> {
  const sql = stripSqlComments(SCHEMA);
  const re = new RegExp(`ADD CONSTRAINT ${constraint}\\s+CHECK\\s*\\(\\s*\\(?\\s*${column}\\s+IN\\s*\\(([^)]*)\\)`, 'g');
  const all = [...sql.matchAll(re)];
  if (all.length === 0) throw new Error(`${constraint} not found`);
  return new Set([...all[all.length - 1][1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
}

/** Literal `<field>: '<value>'` written right after `.from('<table>')` in Edge Functions. */
function functionWrites(table: string, field: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(ROOT, 'supabase/functions');
  const files: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of readdirSync(join(dir, d.name))) {
      if (f.endsWith('.ts') && !f.endsWith('.test.ts')) files.push(join(dir, d.name, f));
    }
  }
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(new RegExp(`\\.from\\('${table}'\\)[\\s\\S]{0,400}?\\.insert\\(`, 'g'))) {
      const window = src.slice(m.index!, m.index! + 900);
      const v = window.match(new RegExp(`\\b${field}:\\s*'([a-z_]+)'`));
      if (v) out.set(v[1], file.replace(ROOT + '/', ''));
    }
  }
  return out;
}

/** `INSERT INTO public.notifications (user_id, kind, …) SELECT …, '<kind>'` in SQL. */
function sqlNotificationKinds(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, text] of [['cron-schedules.sql', CRON], ['supabase-schema.sql', SCHEMA]] as const) {
    const sql = stripSqlComments(text);
    for (const m of sql.matchAll(/INSERT INTO public\.notifications\s*\(\s*user_id\s*,\s*kind\b[^)]*\)\s*(?:SELECT|VALUES\s*\()\s*[^,]+,\s*'([a-z_]+)'/g)) {
      out.set(m[1], name);
    }
  }
  return out;
}

describe('CHECK constraints accept what the code writes', () => {
  const kinds = lastCheckValues('notifications_kind_check', 'kind');
  const reasons = lastCheckValues('karma_events_reason_check', 'reason');

  it('parses the constraints and the writers (sanity)', () => {
    expect(kinds.has('follow')).toBe(true);
    expect(reasons.has('consensus_win')).toBe(true);
    expect(functionWrites('notifications', 'kind').size).toBeGreaterThan(0);
    expect(sqlNotificationKinds().has('vertex_token_expiring')).toBe(true);
    expect(existsSync(join(ROOT, 'supabase/functions/weekly-expert-lottery/index.ts'))).toBe(true);
  });

  it('every notification kind an Edge Function or SQL job inserts is allowed', () => {
    const missing = [...functionWrites('notifications', 'kind'), ...sqlNotificationKinds()]
      .filter(([k]) => !kinds.has(k))
      .map(([k, where]) => `${k} (${where})`);
    expect(missing).toEqual([]);
  });

  it('every karma reason an Edge Function inserts is allowed', () => {
    const missing = [...functionWrites('karma_events', 'reason')]
      .filter(([r]) => !reasons.has(r))
      .map(([r, where]) => `${r} (${where})`);
    expect(missing).toEqual([]);
  });
});

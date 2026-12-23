/**
 * Reads the notification kinds (and karma reasons) the schema allows and
 * the ones Edge Functions and SQL write. Shared by
 * notification-kinds-check.test.ts and notification-kinds-view.test.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = join(__dirname, '../../..');
const SCHEMA = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const CRON = readFileSync(join(ROOT, 'docs/specs/infra/cron-schedules.sql'), 'utf8');

export function stripSqlComments(sql: string): string {
  return sql.replace(/(^|\s)--.*$/gm, '$1');
}

/** Values of the LAST `<constraint> CHECK (<column> IN (...))` in the schema. */
export function lastCheckValues(constraint: string, column: string): Set<string> {
  const sql = stripSqlComments(SCHEMA);
  const re = new RegExp(`ADD CONSTRAINT ${constraint}\\s+CHECK\\s*\\(\\s*\\(?\\s*${column}\\s+IN\\s*\\(([^)]*)\\)`, 'g');
  const all = [...sql.matchAll(re)];
  if (all.length === 0) throw new Error(`${constraint} not found`);
  return new Set([...all[all.length - 1][1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
}

/** Literal `<field>: '<value>'` written right after `.from('<table>')` in Edge Functions. */
export function functionWrites(table: string, field: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(ROOT, 'supabase/functions');
  // Handlers live in subfolders too (admin/handlers/*.ts).
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) files.push(f);
    }
  };
  walk(dir);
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
export function sqlNotificationKinds(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, text] of [['cron-schedules.sql', CRON], ['supabase-schema.sql', SCHEMA]] as const) {
    const sql = stripSqlComments(text);
    for (const m of sql.matchAll(/INSERT INTO public\.notifications\s*\(\s*user_id\s*,\s*kind\b[^)]*\)\s*(?:SELECT|VALUES\s*\()\s*[^,]+,\s*'([a-z_]+)'/g)) {
      out.set(m[1], name);
    }
  }
  return out;
}


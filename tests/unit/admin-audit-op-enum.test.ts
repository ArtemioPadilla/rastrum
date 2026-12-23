/**
 * Every op written to public.admin_audit must be a public.audit_op value.
 *
 * The admin dispatcher runs the handler first and inserts the audit row
 * after (supabase/functions/admin/index.ts), so an op missing from the enum
 * means the action takes effect but its audit row fails and the console
 * sees an error. expert_app.approve/reject and user.merge (since retired)
 * shipped that way.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCHEMA = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8')
  .replace(/(^|\s)--.*$/gm, '$1');
const HANDLERS = join(ROOT, 'supabase/functions/admin/handlers');

function enumValues(): Set<string> {
  const values = new Set<string>();
  const create = SCHEMA.match(/CREATE TYPE public\.audit_op AS ENUM \(([\s\S]*?)\);/);
  if (!create) throw new Error('CREATE TYPE public.audit_op not found');
  for (const m of create[1].matchAll(/'([^']+)'/g)) values.add(m[1]);
  for (const m of SCHEMA.matchAll(/ALTER TYPE public\.audit_op ADD VALUE IF NOT EXISTS '([^']+)'/g)) values.add(m[1]);
  return values;
}

function handlerOps(): Map<string, string> {
  const ops = new Map<string, string>();
  for (const f of readdirSync(HANDLERS).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
    for (const m of readFileSync(join(HANDLERS, f), 'utf8').matchAll(/^\s*op:\s*'([^']+)'/gm)) ops.set(m[1], f);
  }
  return ops;
}

function sqlInsertOps(): string[] {
  return [...SCHEMA.matchAll(
    /INSERT INTO public\.admin_audit\s*\(\s*actor_id,\s*op\b[^)]*\)\s*VALUES\s*\(\s*[\w.]+,\s*'([^']+)'/g,
  )].map((m) => m[1]);
}

describe('admin_audit ops are audit_op enum values', () => {
  const values = enumValues();
  const ops = handlerOps();

  it('parses the inputs (sanity)', () => {
    expect(values.size).toBeGreaterThanOrEqual(40);
    expect(ops.size).toBeGreaterThanOrEqual(35);
    expect(sqlInsertOps()).toContain('account_delete');
  });

  it('every admin dispatcher handler op is in the enum', () => {
    expect([...ops].filter(([op]) => !values.has(op)).map(([op, f]) => `${op} (${f})`)).toEqual([]);
  });

  it('a retired action keeps its value, so the audit rows it wrote stay readable', () => {
    expect(values.has('user.merge')).toBe(true);
    expect(ops.has('user.merge')).toBe(false);
  });

  it('every literal op inserted by the schema is in the enum', () => {
    expect(sqlInsertOps().filter((op) => !values.has(op))).toEqual([]);
  });
});

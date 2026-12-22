/**
 * report.resolve against a fake client (#1082): a report that is already gone
 * is recorded as resolved; a failed read or update is thrown so the dispatcher
 * records the failure instead of claiming success.
 */
import { assertEquals, assertRejects } from '@std/assert';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Actor } from '../_shared/auth.ts';
import { reportResolveHandler } from './report-resolve.ts';

const REPORT_ID = '3f1c2b9a-6d4e-4f7a-9b2c-0e8d7a6b5c42';
type Res = { data: unknown; error: { message: string } | null };

function fakeAdmin(opts: { read?: Res[]; update?: Res }) {
  const reads = [...(opts.read ?? [])];
  const calls: string[] = [];
  const client = {
    from(table: string) {
      let op = 'select';
      const q = {
        select(cols: string) { calls.push(`${table}.select(${cols})`); return q; },
        update(vals: Record<string, unknown>) { op = 'update'; calls.push(`${table}.update(${JSON.stringify(vals)})`); return q; },
        eq(col: string, val: string) { calls.push(`eq(${col},${val})`); return q; },
        maybeSingle() { return Promise.resolve(reads.shift() ?? { data: null, error: null }); },
        // As PostgREST: .single() on no row is an error, .maybeSingle() is not.
        single() {
          const r = reads.shift() ?? { data: null, error: null };
          return Promise.resolve(r.data === null && !r.error ? { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned' } } : r);
        },
        then(resolve: (r: Res) => unknown) {
          return Promise.resolve(op === 'update' ? (opts.update ?? { data: null, error: null }) : { data: null, error: null }).then(resolve);
        },
      };
      return q;
    },
  };
  return { admin: client as unknown as SupabaseClient, calls };
}

const actor = { id: 'mod-1' } as unknown as Actor;
const run = (admin: SupabaseClient) => reportResolveHandler.execute(admin, { report_id: REPORT_ID }, actor, 'reason');

Deno.test('report.resolve: a report already gone is recorded as resolved, with no update', async () => {
  const { admin, calls } = fakeAdmin({ read: [{ data: null, error: null }] });
  const out = await run(admin);
  assertEquals(out.before, null);
  assertEquals(out.after, null);
  assertEquals(out.target, { type: 'report', id: REPORT_ID });
  assertEquals((out.result as { note: string }).note, 'report not found; treated as already resolved');
  assertEquals(calls.filter((c) => c.includes('.update(')), []);
});

Deno.test('report.resolve: an open report is set to resolved and both rows are returned', async () => {
  const { admin, calls } = fakeAdmin({
    read: [{ data: { id: REPORT_ID, status: 'open' }, error: null }, { data: { id: REPORT_ID, status: 'resolved' }, error: null }],
  });
  const out = await run(admin);
  assertEquals(out.before, { id: REPORT_ID, status: 'open' });
  assertEquals(out.after, { id: REPORT_ID, status: 'resolved' });
  assertEquals(out.target, { type: 'report', id: REPORT_ID });
  assertEquals(calls.includes('reports.update({"status":"resolved"})'), true);
  assertEquals(calls.filter((c) => c === `eq(id,${REPORT_ID})`).length, 3);
});

Deno.test('report.resolve: a failed read throws and updates nothing', async () => {
  const { admin, calls } = fakeAdmin({ read: [{ data: null, error: { message: 'connection reset' } }] });
  await assertRejects(() => run(admin), Error, 'report.resolve: connection reset');
  assertEquals(calls.filter((c) => c.includes('.update(')), []);
});

Deno.test('report.resolve: a failed update throws', async () => {
  const { admin } = fakeAdmin({
    read: [{ data: { id: REPORT_ID, status: 'open' }, error: null }],
    update: { data: null, error: { message: 'permission denied' } },
  });
  await assertRejects(() => run(admin), Error, 'report.resolve: permission denied');
});

Deno.test('report.resolve: needs a moderator and a uuid report_id', () => {
  assertEquals(reportResolveHandler.requiredRole, 'moderator');
  assertEquals(reportResolveHandler.payloadSchema.safeParse({ report_id: REPORT_ID }).success, true);
  assertEquals(reportResolveHandler.payloadSchema.safeParse({ report_id: 'nope' }).success, false);
});

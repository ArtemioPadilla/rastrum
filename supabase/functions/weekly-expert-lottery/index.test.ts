import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { chooseWinner, eligibleValidators, handler, isoWeek, previousIsoWeek } from './index.ts';
import { setErrorSinkClientForTests, type ErrorSinkClient } from '../_shared/error-reporter.ts';

const NOW = new Date('2026-12-20T17:47:00Z'); // Sunday of 2026-W51

Deno.test('isoWeek: known dates, including year boundaries', () => {
  assertEquals(isoWeek(NOW), '2026-W51');
  assertEquals(isoWeek(new Date('2026-12-14T00:00:00Z')), '2026-W51'); // Monday
  assertEquals(isoWeek(new Date('2027-01-01T12:00:00Z')), '2026-W53'); // 2026 has 53 weeks
  assertEquals(isoWeek(new Date('2027-01-04T00:00:00Z')), '2027-W01');
  assertEquals(isoWeek(new Date('2021-01-03T00:00:00Z')), '2020-W53');
  assertEquals(isoWeek(new Date('2024-12-30T00:00:00Z')), '2025-W01');
  assertEquals(isoWeek(new Date('2026-01-01T00:00:00Z')), '2026-W01');
  assertEquals(previousIsoWeek(NOW), '2026-W50');
  assertEquals(previousIsoWeek(new Date('2027-01-04T00:00:00Z')), '2026-W53');
});

Deno.test('eligibleValidators: at least 3 accepted validations', () => {
  const rows = [
    ...Array(3).fill({ validated_by: 'a' }),
    ...Array(2).fill({ validated_by: 'b' }),
    ...Array(5).fill({ validated_by: 'c' }),
    { validated_by: null },
  ];
  assertEquals(eligibleValidators(rows), ['a', 'c']);
});

Deno.test("chooseWinner: last week's winner is skipped unless nobody else is eligible", () => {
  assertEquals(chooseWinner([], []), null);
  for (const r of [0, 0.5, 0.999]) assertEquals(chooseWinner(['a', 'b'], ['a'], () => r), 'b');
  assertEquals(chooseWinner(['a'], ['a'], () => 0.3), 'a');
  assertEquals(chooseWinner(['a', 'b', 'c'], [], () => 0.999), 'c');
});

// ── handler against a fake PostgREST ───────────────────────────────

interface Db {
  thisWeek?: number;
  lastWeekWinners?: string[];
  validations?: string[];
  fail?: 'karma' | 'notifications' | 'ledger';
}

async function run(db: Db) {
  const writes: Array<{ table: string; row: Record<string, unknown> }> = [];
  const errors: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = { from: () => ({ insert: (row) => { errors.push(row); return Promise.resolve({ error: null }); } }) };
  setErrorSinkClientForTests(sink);
  const saved = ['CRON_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('CRON_SECRET', 'cron');
  Deno.env.set('SUPABASE_URL', 'http://pg.test');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'role');
  const original = globalThis.fetch;
  const ok = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const table = u.pathname.replace('/rest/v1/', '');
    if (req.method === 'POST') {
      const row = await req.json();
      if (db.fail && table === ({ karma: 'karma_events', notifications: 'notifications', ledger: 'weekly_validator_rewards' })[db.fail]) {
        return new Response(JSON.stringify({ code: '23514', message: 'check violation' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      writes.push({ table, row });
      return new Response(null, { status: 201 });
    }
    if (table === 'weekly_validator_rewards' && req.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-range': `*/${db.thisWeek ?? 0}` } });
    }
    if (table === 'weekly_validator_rewards') {
      assertEquals(u.searchParams.get('week_iso'), 'eq.2026-W50');
      return ok((db.lastWeekWinners ?? []).map((user_id) => ({ user_id })));
    }
    if (table === 'identifications') {
      return ok((db.validations ?? []).map((validated_by) => ({ validated_by })));
    }
    throw new Error(`unexpected ${req.method} ${u.href}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }), () => NOW);
    return { status: res.status, body: await res.json(), writes, errors };
  } finally {
    globalThis.fetch = original;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const three = (u: string) => [u, u, u];

Deno.test('lottery: writes ledger, karma (expert_id_lottery_win) and notification, in that order', async () => {
  const r = await run({ validations: three('a') });
  assertEquals(r.status, 200);
  assertEquals(r.body, { awarded: true, week: '2026-W51', eligible: 1, excluded_last_week: 0 });
  assertEquals(r.writes.map((w) => w.table), ['weekly_validator_rewards', 'karma_events', 'notifications']);
  assertEquals(r.writes[0].row.week_iso, '2026-W51');
  assertEquals(r.writes[1].row.reason, 'expert_id_lottery_win');
  assertEquals(r.writes[2].row.kind, 'expert_id_lottery_win');
  assert(!JSON.stringify(r.body).includes('"a"'), 'response carries no user id');
});

Deno.test('lottery: a second run in the same ISO week awards nothing', async () => {
  const r = await run({ thisWeek: 1, validations: three('a') });
  assertEquals(r.body.reason, 'already_awarded');
  assertEquals(r.writes, []);
});

Deno.test("lottery: last week's winner is excluded when someone else is eligible", async () => {
  for (let i = 0; i < 5; i++) {
    const r = await run({ lastWeekWinners: ['a'], validations: [...three('a'), ...three('b')] });
    assertEquals(r.writes[0].row.user_id, 'b');
  }
});

Deno.test('lottery: nobody eligible → no writes', async () => {
  const r = await run({ validations: ['a', 'a', 'b'] });
  assertEquals(r.body, { awarded: false, reason: 'no_eligible_validators', week: '2026-W51' });
  assertEquals(r.writes, []);
});

Deno.test('lottery: a rejected write is a 500 and a function_errors row, never a silent 200', async () => {
  for (const [fail, code] of [['karma', 'karma_insert_failed'], ['notifications', 'notification_insert_failed'], ['ledger', 'ledger_insert_failed']] as const) {
    const r = await run({ validations: three('a'), fail });
    assertEquals(r.status, 500, fail);
    assertEquals(r.body.error, code);
    assertEquals(r.errors.map((e) => e.code), [code]);
  }
});

Deno.test('lottery: no X-Cron-Secret → 403', async () => {
  const saved = Deno.env.get('CRON_SECRET');
  Deno.env.set('CRON_SECRET', 'cron');
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST' }));
    assertEquals(res.status, 403);
    await res.body?.cancel();
  } finally {
    if (saved === undefined) Deno.env.delete('CRON_SECRET'); else Deno.env.set('CRON_SECRET', saved);
  }
});

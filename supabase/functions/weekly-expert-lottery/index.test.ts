import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { acceptedVotes, chooseWinner, ctaFor, eligibleValidators, handler, isoWeek, isoWeekStart, previousIsoWeek } from './index.ts';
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

// ── pure helpers added for eligibility and the CTA ──────────────────

Deno.test('acceptedVotes: a vote counts only when it agrees with a research-grade primary', () => {
  const rg = new Map([['o1', 't1'], ['o2', 't2']]);
  const votes = [
    { validated_by: 'a', observation_id: 'o1', taxon_id: 't1' }, // agrees
    { validated_by: 'a', observation_id: 'o2', taxon_id: 't9' }, // disagrees
    { validated_by: 'a', observation_id: 'o3', taxon_id: 't1' }, // not research grade
    { validated_by: 'a', observation_id: 'o1', taxon_id: null },
  ];
  assertEquals(acceptedVotes(votes, rg).length, 1);
});

Deno.test('isoWeekStart and ctaFor', () => {
  assertEquals(isoWeekStart(NOW).toISOString(), '2026-12-14T00:00:00.000Z');
  assertEquals(ctaFor('en'), '/en/profile/observations/');
  assertEquals(ctaFor('es'), '/es/perfil/observaciones/');
  assertEquals(ctaFor(null), '/es/perfil/observaciones/');
});

// ── handler against a stateful fake PostgREST ──────────────────────

interface Ledger { week_iso: string; user_id: string; awarded_at: string }
interface World {
  ledger?: Ledger[];
  /** validator → number of accepted votes this week */
  votes?: Record<string, number>;
  /** validators whose votes disagree with the research-grade taxon */
  disagreeing?: Record<string, number>;
  banned?: string[];
  expiredBan?: string[];
  deleted?: string[];
  karma?: string[];          // users with a karma row this week
  notified?: string[];       // users with a notification this week
  lang?: Record<string, string>;
  fail?: 'karma_events' | 'notifications' | 'weekly_validator_rewards';
  /** another run inserts an earlier ledger row for this user at the same time */
  rival?: string;
}

async function run(w: World) {
  const ledger = [...(w.ledger ?? [])];
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const errors: Array<Record<string, unknown>> = [];
  const sink: ErrorSinkClient = { from: () => ({ insert: (row) => { errors.push(row); return Promise.resolve({ error: null }); } }) };
  setErrorSinkClientForTests(sink);
  const saved = ['CRON_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set('CRON_SECRET', 'cron');
  Deno.env.set('SUPABASE_URL', 'http://pg.test');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'role');

  // Votes: each accepted vote on its own research-grade observation.
  const votes: Array<{ validated_by: string; observation_id: string; taxon_id: string }> = [];
  const primaries: Array<{ observation_id: string; taxon_id: string }> = [];
  let n = 0;
  for (const [u, c] of Object.entries(w.votes ?? {})) {
    for (let i = 0; i < c; i++) { const o = `o${n++}`; votes.push({ validated_by: u, observation_id: o, taxon_id: 't' }); primaries.push({ observation_id: o, taxon_id: 't' }); }
  }
  for (const [u, c] of Object.entries(w.disagreeing ?? {})) {
    for (let i = 0; i < c; i++) { const o = `o${n++}`; votes.push({ validated_by: u, observation_id: o, taxon_id: 'other' }); primaries.push({ observation_id: o, taxon_id: 't' }); }
  }
  const inList = (v: string | null) => (v ?? '').replace(/^in\.\(/, '').replace(/\)$/, '').split(',').map((x) => x.replace(/^"|"$/g, ''));
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const count = (c: number) => new Response(null, { status: 200, headers: { 'content-range': `*/${c}` } });

  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const table = u.pathname.replace('/rest/v1/', '');
    const q = (k: string) => u.searchParams.get(k);
    if (req.method === 'POST') {
      const row = await req.json();
      if (w.fail === table) return new Response(JSON.stringify({ code: '23514', message: 'x' }), { status: 400, headers: { 'content-type': 'application/json' } });
      inserts.push({ table, row });
      if (table === 'weekly_validator_rewards') {
        ledger.push(row);
        if (w.rival) ledger.push({ week_iso: row.week_iso, user_id: w.rival, awarded_at: '2026-12-20T17:46:59.000Z' });
      }
      return new Response(null, { status: 201 });
    }
    if (req.method === 'DELETE' && table === 'weekly_validator_rewards') {
      const week = q('week_iso')!.slice(3), user = q('user_id')!.slice(3);
      for (let i = ledger.length - 1; i >= 0; i--) if (ledger[i].week_iso === week && ledger[i].user_id === user) ledger.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    if (table === 'weekly_validator_rewards') {
      const week = q('week_iso')!.slice(3);
      return ok(ledger.filter((l) => l.week_iso === week)
        .sort((a, b) => a.awarded_at.localeCompare(b.awarded_at) || a.user_id.localeCompare(b.user_id)));
    }
    if (table === 'identifications') {
      if (q('is_primary') === 'eq.false') return ok(votes);
      const ids = new Set(inList(q('observation_id')));
      return ok(primaries.filter((p) => ids.has(p.observation_id)));
    }
    if (table === 'users' && q('select') === 'id') {
      return ok(inList(q('id')).filter((id) => !(w.deleted ?? []).includes(id)).map((id) => ({ id })));
    }
    if (table === 'users') return ok(w.lang?.[q('id')!.slice(3)] ? [{ preferred_language: w.lang[q('id')!.slice(3)] }] : []);
    if (table === 'user_bans') {
      return ok([
        ...(w.banned ?? []).map((user_id) => ({ user_id, expires_at: null })),
        ...(w.expiredBan ?? []).map((user_id) => ({ user_id, expires_at: '2026-01-01T00:00:00Z' })),
      ]);
    }
    if (table === 'karma_events') return count((w.karma ?? []).includes(q('user_id')!.slice(3)) ? 1 : 0);
    if (table === 'notifications') return count((w.notified ?? []).includes(q('user_id')!.slice(3)) ? 1 : 0);
    throw new Error(`unexpected ${req.method} ${u.href}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }), () => NOW);
    return { status: res.status, body: await res.json(), inserts, errors, ledger };
  } finally {
    globalThis.fetch = original;
    setErrorSinkClientForTests(undefined);
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const tables = (r: { inserts: Array<{ table: string }> }) => r.inserts.map((i) => i.table);

Deno.test('lottery: ledger, karma (expert_id_lottery_win), notification, in that order', async () => {
  const r = await run({ votes: { a: 3 } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { awarded: true, week: '2026-W51', eligible: 1, excluded_last_week: 0 });
  assertEquals(tables(r), ['weekly_validator_rewards', 'karma_events', 'notifications']);
  assertEquals(r.inserts[1].row.reason, 'expert_id_lottery_win');
  assertEquals(r.inserts[2].row.kind, 'expert_id_lottery_win');
  assert(!JSON.stringify(r.body).includes('"a"'), 'response carries no user id');
});

Deno.test('lottery: only votes agreeing with a research-grade primary count', async () => {
  const r = await run({ votes: { a: 2 }, disagreeing: { a: 5, b: 9 } });
  assertEquals(r.body.reason, 'no_eligible_validators');
  assertEquals(r.inserts, []);
});

Deno.test('lottery: banned and deleted accounts never win; an expired ban does not block', async () => {
  const blocked = await run({ votes: { a: 3, b: 3 }, banned: ['a'], deleted: ['b'] });
  assertEquals(blocked.body.reason, 'no_eligible_validators');
  const expired = await run({ votes: { a: 3 }, expiredBan: ['a'] });
  assertEquals(expired.body.awarded, true);
});

Deno.test("lottery: last week's winner is excluded when someone else is eligible", async () => {
  for (let i = 0; i < 5; i++) {
    const r = await run({ ledger: [{ week_iso: '2026-W50', user_id: 'a', awarded_at: '2026-12-13T17:47:00Z' }], votes: { a: 3, b: 3 } });
    assertEquals(r.inserts[0].row.user_id, 'b');
  }
});

Deno.test('lottery: a rerun the same week awards nobody new and completes a partial award', async () => {
  const ledger = [{ week_iso: '2026-W51', user_id: 'a', awarded_at: '2026-12-20T17:47:00Z' }];
  const complete = await run({ ledger, votes: { b: 3 }, karma: ['a'], notified: ['a'] });
  assertEquals(complete.body, { awarded: false, reason: 'already_awarded', week: '2026-W51', completed: [] });
  assertEquals(complete.inserts, []);
  const partial = await run({ ledger, votes: { b: 3 }, karma: ['a'], lang: { a: 'en' } });
  assertEquals(partial.body.completed, ['notification']);
  assertEquals(tables(partial), ['notifications']);
  assertEquals(partial.inserts[0].row.user_id, 'a');
  assertEquals((partial.inserts[0].row.payload as Record<string, unknown>).cta_url, '/en/profile/observations/');
});

Deno.test('lottery: two overlapping runs resolve to one winner (the later row removes itself)', async () => {
  const r = await run({ votes: { a: 3 }, rival: '0-earlier' });
  assertEquals(r.body.reason, 'already_awarded');
  assertEquals(r.ledger.map((l) => l.user_id), ['0-earlier']);
  assertEquals(tables(r), ['weekly_validator_rewards']);
});

Deno.test('lottery: a rejected write is a 500 and a function_errors row, never a silent 200', async () => {
  for (const [fail, code] of [['karma_events', 'karma_insert_failed'], ['notifications', 'notification_insert_failed'], ['weekly_validator_rewards', 'ledger_insert_failed']] as const) {
    const r = await run({ votes: { a: 3 }, fail });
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

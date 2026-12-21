import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { chooseWinner, ctaFor, drawPool, eligibleValidators, handler, isoWeek, isoWeekStart, previousIsoWeek, secureRandom, thanksAllowed, thanksCopy } from './index.ts';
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

Deno.test('secureRandom stays in [0, 1)', () => {
  for (let i = 0; i < 1000; i++) {
    const r = secureRandom();
    assert(r >= 0 && r < 1, String(r));
  }
});

Deno.test('isoWeekStart and ctaFor', () => {
  assertEquals(isoWeekStart(NOW).toISOString(), '2026-12-14T00:00:00.000Z');
  assertEquals(ctaFor('en'), '/en/profile/');
  assertEquals(ctaFor('es'), '/es/perfil/');
  assertEquals(ctaFor(null), '/es/perfil/');
});

// ── handler against a stateful fake PostgREST ──────────────────────

interface Ledger { week_iso: string; user_id: string; awarded_at: string }
interface World {
  ledger?: Ledger[];
  /** validator → consensus_win karma events in the last 7 days */
  votes?: Record<string, number>;
  banned?: string[];
  expiredBan?: string[];
  /** merged-away accounts (deleted_merged_ username) */
  deleted?: string[];
  karma?: string[];          // users with a karma row this week
  notified?: string[];       // users with a notification this week
  lang?: Record<string, string>;
  /** users.notification_prefs per user */
  prefs?: Record<string, unknown>;
  failUserRead?: boolean;
  fail?: 'karma_events' | 'notifications' | 'weekly_validator_rewards';
  failCode?: string;
  failDelete?: boolean;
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

  const wins: Array<{ user_id: string }> = [];
  for (const [u, c] of Object.entries(w.votes ?? {})) for (let i = 0; i < c; i++) wins.push({ user_id: u });
  const seen: URL[] = [];
  const inList = (v: string | null) => (v ?? '').replace(/^in\.\(/, '').replace(/\)$/, '').split(',').map((x) => x.replace(/^"|"$/g, ''));
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const count = (c: number) => new Response(null, { status: 200, headers: { 'content-range': `*/${c}` } });

  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    const table = u.pathname.replace('/rest/v1/', '');
    const q = (k: string) => u.searchParams.get(k);
    seen.push(u);
    if (req.method === 'POST') {
      const row = await req.json();
      if (w.fail === table) return new Response(JSON.stringify({ code: w.failCode ?? '23514', message: 'x' }), { status: 409, headers: { 'content-type': 'application/json' } });
      inserts.push({ table, row });
      if (table === 'weekly_validator_rewards') {
        ledger.push({ ...row, awarded_at: row.awarded_at ?? '2026-12-20T17:47:00.500Z' });
        if (w.rival) ledger.push({ week_iso: row.week_iso, user_id: w.rival, awarded_at: '2026-12-20T17:47:00.100Z' });
      }
      return new Response(null, { status: 201 });
    }
    if (req.method === 'DELETE' && table === 'weekly_validator_rewards') {
      if (w.failDelete) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      const week = q('week_iso')!.slice(3), user = q('user_id')!.slice(3);
      for (let i = ledger.length - 1; i >= 0; i--) if (ledger[i].week_iso === week && ledger[i].user_id === user) ledger.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    if (table === 'weekly_validator_rewards') {
      const week = q('week_iso')!.slice(3);
      return ok(ledger.filter((l) => l.week_iso === week)
        .sort((a, b) => a.awarded_at.localeCompare(b.awarded_at) || a.user_id.localeCompare(b.user_id)));
    }
    if (table === 'karma_events' && req.method === 'GET') {
      assertEquals(q('reason'), 'eq.consensus_win');
      return ok(wins);
    }
    if (table === 'users' && q('select') === 'id') {
      assertEquals(q('or'), '(username.is.null,username.not.like.deleted_merged_*)');
      return ok(inList(q('id')).filter((id) => !(w.deleted ?? []).includes(id)).map((id) => ({ id })));
    }
    if (table === 'users') {
      assertEquals(q('select'), 'preferred_lang,notification_prefs');
      if (w.failUserRead) return new Response(JSON.stringify({ message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      const id = q('id')!.slice(3);
      return ok([{ preferred_lang: w.lang?.[id] ?? null, notification_prefs: w.prefs?.[id] ?? {} }]);
    }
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
    return { status: res.status, body: await res.json(), inserts, errors, ledger, seen };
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
  assertEquals(r.body, { awarded: true, week: '2026-W51', eligible: 1, pool: 1, excluded_last_week: 0, completed: ['karma', 'notification'] });
  assertEquals(tables(r), ['weekly_validator_rewards', 'karma_events', 'notifications']);
  assertEquals(r.inserts[1].row.reason, 'expert_id_lottery_win');
  assertEquals(r.inserts[2].row.kind, 'expert_id_lottery_win');
  assert(!JSON.stringify(r.body).includes('"a"'), 'response carries no user id');
});

Deno.test('lottery: eligibility is ≥3 server-written consensus_win events in 7 days', async () => {
  const r = await run({ votes: { a: 2, b: 2 } });
  assertEquals(r.body.reason, 'no_eligible_validators');
  assertEquals(r.inserts, []);
  const q = r.seen.find((u) => u.pathname === '/rest/v1/karma_events')!;
  assertEquals(q.searchParams.get('created_at'), 'gte.2026-12-13T17:47:00.000Z');
  assert(!r.seen.some((u) => u.pathname === '/rest/v1/identifications'), 'client-written vote rows are not trusted');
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
  const payload = partial.inserts[0].row.payload as Record<string, unknown>;
  assertEquals(payload.cta_url, '/en/profile/');
  // A rerun does not know how many were in the draw: no number is made up.
  assertEquals(payload.pool, null);
  assert(!/among \d/.test(String(payload.body_en)), String(payload.body_en));
});

Deno.test('lottery: two overlapping runs resolve to one winner (the later row removes itself)', async () => {
  const r = await run({ votes: { a: 3 }, rival: 'z-earlier' });
  assertEquals(r.body.reason, 'already_awarded');
  assertEquals(r.ledger.map((l) => l.user_id), ['z-earlier']);
  assertEquals(tables(r), ['weekly_validator_rewards']);
  assert(!('awarded_at' in r.inserts[0].row), 'awarded_at is left to the database clock');
});

Deno.test('lottery: the one-per-week index (23505) means another run already won', async () => {
  const r = await run({ votes: { a: 3 }, fail: 'weekly_validator_rewards', failCode: '23505' });
  assertEquals(r.status, 200);
  assertEquals(r.body.reason, 'already_awarded');
  assertEquals(r.errors, []);
});

Deno.test('lottery: a failed self-removal is reported, not hidden', async () => {
  const r = await run({ votes: { a: 3 }, rival: 'z-earlier', failDelete: true });
  assertEquals(r.status, 500);
  assertEquals(r.body.error, 'ledger_delete_failed');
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

// ── recognition only: honest copy, a lever to turn it off ───────────

Deno.test('the note says how many were in the draw (last week excluded)', async () => {
  const r = await run({ ledger: [{ week_iso: '2026-W50', user_id: 'a', awarded_at: '2026-12-13T17:47:00Z' }], votes: { a: 3, b: 3, c: 4 } });
  assertEquals(r.body.pool, 2);
  const payload = r.inserts[2].row.payload as Record<string, unknown>;
  assertEquals(payload.pool, 2);
  assert(String(payload.body_en).includes('drawn among 2'), String(payload.body_en));
  assert(String(payload.body_es).includes('saliste entre 2'), String(payload.body_es));
  assertEquals(drawPool(['a', 'b'], ['a', 'b']), ['a', 'b']);
});

Deno.test('notification_prefs.inbox.validator_thanks = false: ledger and karma only, no note', async () => {
  const r = await run({ votes: { a: 3 }, prefs: { a: { inbox: { validator_thanks: false } } } });
  assertEquals(r.status, 200);
  assertEquals(tables(r), ['weekly_validator_rewards', 'karma_events']);
  assertEquals(r.body.completed, ['karma', 'notification_off']);
  // Other preferences do not turn it off.
  const other = await run({ votes: { a: 3 }, prefs: { a: { push: { validator_thanks: false }, inbox: { other: false } } } });
  assertEquals(tables(other), ['weekly_validator_rewards', 'karma_events', 'notifications']);
});

Deno.test('a preference that cannot be read sends no note, and says so', async () => {
  const r = await run({ votes: { a: 3 }, failUserRead: true });
  assertEquals(r.status, 200);
  assertEquals(tables(r), ['weekly_validator_rewards', 'karma_events']);
  assertEquals(r.errors.map((e) => e.code), ['prefs_read_failed']);
});

Deno.test('thanksAllowed: opt-out model', () => {
  assertEquals(thanksAllowed(null), true);
  assertEquals(thanksAllowed({}), true);
  assertEquals(thanksAllowed({ inbox: { validator_thanks: true } }), true);
  assertEquals(thanksAllowed({ inbox: { validator_thanks: false } }), false);
});

// Recognition only. The copy must never promise or imply a reward, a claim
// or urgency (docs/algorithms "no engagement bait").
export const BANNED_WORDING = /\b(won|win|winner|prize|reward|free|claim|gift|redeem|congrat\w*|hurry|now|today only|don'?t miss|last chance|ganaste|ganador\w*|premio|recompensa|gratis|regal\w*|reclam\w*|canjea\w*|felicidades|apresúrate|no te lo pierdas|última oportunidad)\b|!|🎉/i;

Deno.test('the copy promises nothing: no prize, claim or urgency wording, in either language', () => {
  for (const pool of [null, 1, 37]) {
    const c = thanksCopy(pool);
    for (const [k, v] of Object.entries(c)) assert(!BANNED_WORDING.test(v), `${k}: ${v}`);
  }
  assert(BANNED_WORDING.test('You won a free expert ID! 🎉'));
  assert(BANNED_WORDING.test('¡Ganaste un ID experto gratis!'));
});

Deno.test('WEEKLY_THANKS_DISABLED=true: nothing is read or written', async () => {
  Deno.env.set('WEEKLY_THANKS_DISABLED', 'true');
  try {
    const r = await run({ votes: { a: 3 } });
    assertEquals(r.body, { awarded: false, reason: 'disabled' });
    assertEquals([r.inserts, r.seen], [[], []]);
  } finally {
    Deno.env.delete('WEEKLY_THANKS_DISABLED');
  }
});

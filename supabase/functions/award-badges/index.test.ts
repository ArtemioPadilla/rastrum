/**
 * award-badges answers 200 only when every badge was evaluated and
 * awarded; any failed read, eligibility query or insert is a 500 naming
 * the badges, and a recipient who already has a badge never sinks a batch.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';

type W = {
  badges?: Array<{ key: string; rule_json: Record<string, unknown> }>;
  failBadges?: boolean;
  eligible?: Record<string, string[] | 'error'>;
  have?: Record<string, string[]>;
  failExisting?: string[];
  failInsert?: string[];
};

async function run(w: W) {
  const env = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const inserts: Array<{ prefer: string; onConflict: string | null; rows: Array<{ user_id: string; badge_key: string }> }> = [];
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.pathname === '/rest/v1/badges') return w.failBadges ? reply({ message: 'down' }, 500) : reply(w.badges ?? []);
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const e = w.eligible?.[u.pathname.slice('/rest/v1/rpc/'.length)] ?? [];
      return e === 'error' ? reply({ message: 'boom' }, 500) : reply(e);
    }
    if (u.pathname === '/rest/v1/user_badges' && req.method === 'GET') {
      const key = (u.searchParams.get('badge_key') ?? '').replace('eq.', '');
      if ((w.failExisting ?? []).includes(key)) return reply({ message: 'down' }, 500);
      return reply((w.have?.[key] ?? []).map((user_id) => ({ user_id })));
    }
    if (u.pathname === '/rest/v1/user_badges' && req.method === 'POST') {
      const rows = await req.json();
      inserts.push({ prefer: req.headers.get('prefer') ?? '', onConflict: u.searchParams.get('on_conflict'), rows });
      if ((w.failInsert ?? []).includes(rows[0].badge_key)) return reply({ message: 'down' }, 500);
      return new Response(null, { status: 201 });
    }
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }));
    return { status: res.status, body: await res.json(), inserts };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const streak = { key: 'streak_7', rule_json: { type: 'streak', min_days: 7 } };
const species = { key: 'species_10', rule_json: { type: 'species_count', threshold: 10 } };

Deno.test('award-badges: awards new recipients only, skipping duplicates at the database', async () => {
  const r = await run({ badges: [streak], eligible: { badge_eligible_streak: ['a', 'b'] }, have: { streak_7: ['a'] } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { awarded: 1 });
  assertEquals(r.inserts.length, 1);
  assertEquals(r.inserts[0].rows, [{ user_id: 'b', badge_key: 'streak_7' }]);
  assertEquals(r.inserts[0].onConflict, 'user_id,badge_key');
  assertEquals(r.inserts[0].prefer.includes('resolution=ignore-duplicates'), true);
});

Deno.test('award-badges: a failed badge read is a 500, not "0 awarded"', async () => {
  const r = await run({ failBadges: true });
  assertEquals(r.status, 500);
  assertEquals(r.body.error, 'badges_read_failed');
});

Deno.test('award-badges: a failed eligibility query names the badge; the others still award', async () => {
  const r = await run({ badges: [streak, species], eligible: { badge_eligible_streak: 'error', badge_eligible_species_count: ['c'] } });
  assertEquals(r.status, 500);
  assertEquals(r.body, { error: 'badges_failed', awarded: 1, failed_badges: ['streak_7'] });
});

Deno.test('award-badges: a failed "already has it" read awards nothing for that badge', async () => {
  const r = await run({ badges: [streak], eligible: { badge_eligible_streak: ['a'] }, failExisting: ['streak_7'] });
  assertEquals(r.status, 500);
  assertEquals(r.body.failed_badges, ['streak_7']);
  assertEquals(r.inserts.length, 0);
});

Deno.test('award-badges: a failed insert is a 500 naming the badge', async () => {
  const r = await run({ badges: [streak], eligible: { badge_eligible_streak: ['a'] }, failInsert: ['streak_7'] });
  assertEquals(r.status, 500);
  assertEquals(r.body, { error: 'badges_failed', awarded: 0, failed_badges: ['streak_7'] });
});

Deno.test('award-badges: no cron secret → 403', async () => {
  Deno.env.set('CRON_SECRET', 'cron');
  const res = await handler(new Request('http://localhost/', { method: 'POST' }));
  assertEquals(res.status, 403);
  await res.body?.cancel();
});

// ── every seeded rule type reaches its predicate ──

async function rpcFor(rule: Record<string, unknown>) {
  const calls: Array<{ fn: string; args: unknown }> = [];
  const env = { CRON_SECRET: 'cron', SUPABASE_URL: 'http://pg.test', SUPABASE_SERVICE_ROLE_KEY: 'role' };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.pathname === '/rest/v1/badges') return reply([{ key: 'b1', rule_json: rule }]);
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const text = await req.text();
      calls.push({ fn: u.pathname.slice('/rest/v1/rpc/'.length), args: text ? JSON.parse(text) : {} });
      return reply([]);
    }
    throw new Error(`unexpected ${req.method} ${u.pathname}`);
  };
  try {
    const res = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron' } }));
    return { status: res.status, body: await res.json(), calls };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

const ROUTES: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
  [{ type: 'nom059_any' }, 'badge_eligible_nom059_any', {}],
  [{ type: 'endemic_first', region: 'MX' }, 'badge_eligible_endemic_mx', {}],
  [{ type: 'habitat_count', habitat: 'cloud_forest', threshold: 5 }, 'badge_eligible_habitat_count', { p_habitat: 'cloud_forest', p_threshold: 5 }],
  [{ type: 'evidence_first', evidence: 'scat' }, 'badge_eligible_evidence_first', { p_evidence: 'scat' }],
  [{ type: 'my_research_grade_count', threshold: 100 }, 'badge_eligible_rg_count', { p_kingdom: null, p_class: null, p_threshold: 100 }],
  [{ type: 'validation_given_count', threshold: 100 }, 'badge_eligible_validation_given', { p_threshold: 100 }],
  [{ type: 'follower_count', threshold: 50 }, 'badge_eligible_follower_count', { p_threshold: 50 }],
  [{ type: 'night_count', threshold: 15 }, 'badge_eligible_night_count', { p_threshold: 15 }],
  [{ type: 'event_participation' }, 'badge_eligible_event_participation', {}],
  [{ type: 'event_top_decile' }, 'badge_eligible_event_top_decile', {}],
];

for (const [rule, fn, args] of ROUTES) {
  Deno.test(`award-badges: ${rule.type} is evaluated by ${fn}`, async () => {
    const r = await rpcFor(rule);
    assertEquals(r.status, 200);
    assertEquals(r.calls, [{ fn, args }]);
  });
}

Deno.test('award-badges: a rule type with no data yet evaluates to nobody, without failing', async () => {
  for (const type of ['endemic_count', 'gbif_count', 'helpful_comments', 'governance_completion']) {
    const r = await rpcFor({ type, threshold: 1 });
    assertEquals(r.status, 200, type);
    assertEquals(r.calls, [], type);
  }
});

Deno.test('award-badges: endemic_first outside MX has no data: nobody, no query', async () => {
  const r = await rpcFor({ type: 'endemic_first', region: 'GT' });
  assertEquals(r.status, 200);
  assertEquals(r.calls, []);
});

Deno.test('award-badges: an unknown rule type is a failed badge, not a silent skip', async () => {
  const r = await rpcFor({ type: 'made_up' });
  assertEquals(r.status, 500);
  assertEquals(r.body.failed_badges, ['b1']);
});

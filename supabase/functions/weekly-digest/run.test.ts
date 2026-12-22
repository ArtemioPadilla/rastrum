/**
 * weekly-digest end to end with fetch stubbed: off unless the flag is on,
 * one digest per due recipient, the link carries uid + token, the send is
 * recorded.
 */
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

const SB = 'https://example.supabase.co';
const MONDAY_14_MX = new Date('2026-12-21T20:00:00Z');
const UID = '22222222-2222-4222-8222-222222222222';
const LATE = '33333333-3333-4333-8333-333333333333';

interface World {
  flag: boolean | null;
  /** Recipients whose claim another run already took. */
  claimedElsewhere?: string[];
  /** Resend answers with this status (default 200). */
  resendStatus?: number;
  /** Extra due recipients. */
  more?: number;
  /** taxon_rarity read fails. */
  sharedFails?: boolean;
}
interface Trace { rpc: number; sends: Array<{ to: string; html: string }>; marked: string[]; released: string[]; resendCalls: number }

async function run(world: World, now = MONDAY_14_MX): Promise<{ status: number; body: Record<string, unknown>; t: Trace }> {
  for (const [k, v] of Object.entries({
    CRON_SECRET: 'cron-test', UNSUBSCRIBE_SECRET: 'unsub-test', SUPABASE_URL: SB,
    SUPABASE_SERVICE_ROLE_KEY: 'svc', RESEND_API_KEY: 'resend-test-placeholder',
  })) Deno.env.set(k, v);
  const { runDigest } = await import('./index.ts');
  const t: Trace = { rpc: 0, sends: [], marked: [], released: [], resendCalls: 0 };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const p = url.pathname;
    if (url.host === 'api.resend.com') {
      t.resendCalls++;
      const b = await req.json();
      if ((world.resendStatus ?? 200) !== 200) return json({ message: 'limit' }, world.resendStatus);
      t.sends.push({ to: Array.isArray(b.to) ? b.to.join(',') : b.to, html: b.html });
      return json({ id: 'e1' });
    }
    if (p === '/rest/v1/app_feature_flags') return json(world.flag === null ? [] : [{ value: world.flag }]);
    if (p === '/rest/v1/rpc/digest_recipients') {
      t.rpc++;
      return json([
        { id: UID, display_name: 'Ana', email: 'ana@example.test', preferred_language: 'es', country_code: 'MX', timezone: 'America/Mexico_City', last_digest_sent_at: null },
        ...Array.from({ length: world.more ?? 0 }, (_, i) => ({
          id: `44444444-4444-4444-8444-00000000000${i}`, display_name: 'X', email: `x${i}@example.test`, preferred_language: 'en',
          country_code: null, timezone: 'America/Mexico_City', last_digest_sent_at: null,
        })),
        // Same hour, but already sent today: not due.
        { id: LATE, display_name: 'Bo', email: 'bo@example.test', preferred_language: 'en', country_code: null, timezone: 'America/Mexico_City', last_digest_sent_at: '2026-12-21T19:00:00Z' },
      ]);
    }
    if (p === '/rest/v1/users' && req.method === 'PATCH') {
      const id = (url.searchParams.get('id') ?? '').replace(/^eq\./, '');
      if (url.searchParams.has('select')) {
        // The claim: conditional on last_digest_sent_at (or=...).
        if (!url.searchParams.get('or')?.includes('last_digest_sent_at.is.null')) throw new Error('claim without condition');
        if (world.claimedElsewhere?.includes(id)) return json([]);
        t.marked.push(id);
        return json([{ id }]);
      }
      t.released.push(id);
      return new Response(null, { status: 204 });
    }
    if (p === '/rest/v1/observations' && (req.method === 'HEAD' || url.searchParams.get('select')?.startsWith('id,') === false && req.headers.get('prefer')?.includes('count'))) {
      return new Response(null, { status: 200, headers: { 'content-range': '*/7' } });
    }
    if (p === '/rest/v1/taxon_rarity') return world.sharedFails ? json({ message: 'down' }, 503) : json([{ taxon_id: 't1' }, { taxon_id: 't2' }]);
    if (p === '/rest/v1/taxa') return json([{ id: 't1', scientific_name: 'Quercus rugosa', common_name_en: 'Netleaf oak', common_name_es: 'Encino' }, { id: 't2', scientific_name: 'Zea mays', common_name_en: 'Maize', common_name_es: 'Maíz' }]);
    if (p === '/rest/v1/rpc/digest_followee_observations') {
      return json([{ id: 'obs-1', observed_at: '2026-12-20T10:00:00Z', scientific_name: 'Danaus plexippus', observer_name: 'carla' }]);
    }
    if (p === '/rest/v1/observations') return json([]);
    if (p === '/rest/v1/api_usage') return json([]);
    if (p === '/rest/v1/function_errors') return json({}, 201);
    throw new Error(`unexpected fetch ${req.method} ${url.href}`);
  };
  try {
    const res = await runDigest(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test' } }), now);
    return { status: res.status, body: await res.json(), t };
  } finally {
    globalThis.fetch = original;
  }
}

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({ name: 'weekly-digest: flag off (or missing) sends nothing and reads no recipients', ...opts, fn: async () => {
  for (const flag of [false, null]) {
    const { status, body, t } = await run({ flag });
    assertEquals(status, 200);
    assertEquals(body, { sent: 0, disabled: 'flag_off' });
    assertEquals(t.rpc, 0);
    assertEquals(t.sends, []);
  }
} });

Deno.test({ name: 'weekly-digest: flag on sends one digest per due recipient, with a working unsubscribe link', ...opts, fn: async () => {
  const { status, body, t } = await run({ flag: true });
  assertEquals(status, 200);
  assertEquals(body.sent, 1);
  assertEquals(t.sends.map((s) => s.to), ['ana@example.test']);
  assert(t.sends[0].html.includes(`/es/cancelar-suscripcion/?uid=${UID}&amp;token=`));
  assert(!t.sends[0].html.includes('PLACEHOLDER'));
  assert(t.sends[0].html.includes('Quercus rugosa'));
  assert(t.sends[0].html.includes('Danaus plexippus'));
  assert(t.sends[0].html.includes('https://rastrum.org/share/obs/?id=obs-1'));
  assertEquals(t.marked, [UID]);
  assertEquals(t.released, []);
} });

Deno.test({ name: 'weekly-digest: a recipient another run already claimed is not sent', ...opts, fn: async () => {
  const { body, t } = await run({ flag: true, claimedElsewhere: [UID] });
  assertEquals(body.sent, 0);
  assertEquals(t.resendCalls, 0);
} });

Deno.test({ name: 'weekly-digest: a refused send releases the claim, a 5xx keeps it, and a 429 stops the run', ...opts, fn: async () => {
  const refused = await run({ flag: true, resendStatus: 422 });
  assertEquals(refused.body.sent, 0);
  assertEquals(refused.t.released, [UID]);
  // A 5xx may have gone out: the claim is kept, so no second copy later.
  const maybe = await run({ flag: true, resendStatus: 500 });
  assertEquals(maybe.t.released, []);
  const limited = await run({ flag: true, resendStatus: 429, more: 3 });
  assertEquals(limited.t.resendCalls, 1); // stopped after the first 429
  assertEquals(limited.body.failed, 1);
  assertEquals(limited.t.released, [UID]);
} });

Deno.test('weekly-digest: certainlyNotSent', async () => {
  const { certainlyNotSent } = await import('./index.ts');
  assertEquals(certainlyNotSent({ skipped: true }), true);
  assertEquals(certainlyNotSent({ error: 'resend_422: bad' }), true);
  assertEquals(certainlyNotSent({ error: 'resend_429: slow down' }), true);
  for (const error of ['resend_500: x', 'resend_408: x', 'resend_409: x', 'network: reset', undefined]) {
    assertEquals(certainlyNotSent({ error }), false, String(error));
  }
});

Deno.test({ name: 'weekly-digest: outside Monday 14:00 local nobody is sent', ...opts, fn: async () => {
  const { body, t } = await run({ flag: true }, new Date('2026-12-22T20:00:00Z'));
  assertEquals(body.sent, 0);
  assertEquals(t.sends, []);
} });

Deno.test({ name: 'weekly-digest: a failed shared read sends nothing (claims untouched)', ...opts, fn: async () => {
  const { status, t } = await run({ flag: true, sharedFails: true });
  assertEquals(status, 500);
  assertEquals(t.resendCalls, 0);
  assertEquals(t.marked, []);
} });

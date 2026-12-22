/**
 * Handler-level smoke contract tests for /functions/v1/export-dwca.
 *
 * Pinned by issue #1031 Tier 1a — these assert the *shape* of the contract
 * (allowed methods, auth requirement, config requirement) without touching
 * the real Supabase backend or invoking the DwC-A builder.
 *
 * The pure DwC builders (buildMetaXml / buildEmlXml / buildOccurrenceTsv)
 * are exercised by the Vitest suite in src/lib/dwca.test.ts; this file
 * only covers the HTTP shell.
 */
import { assertEquals } from '@std/assert';
import { handler } from './index.ts';
import JSZip from 'jszip';

function withEnv(): void {
  Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
  Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
}

function clearEnv(): void {
  Deno.env.delete('SUPABASE_URL');
  Deno.env.delete('SUPABASE_ANON_KEY');
  Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
}

Deno.test('export-dwca: rejects PUT with 405', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'PUT' }));
  assertEquals(res.status, 405);
});

Deno.test('export-dwca: OPTIONS preflight returns 200 with CORS', async () => {
  const res = await handler(new Request('http://localhost/', { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('access-control-allow-origin'), '*');
});

Deno.test('export-dwca: GET without env returns 500', async () => {
  clearEnv();
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 500);
});

Deno.test('export-dwca: GET without auth returns 401', async () => {
  withEnv();
  const res = await handler(new Request('http://localhost/', { method: 'GET' }));
  assertEquals(res.status, 401);
});

// A stand-in for Supabase: auth answers for one user, and /rest/v1 answers
// observations / media with what the test gives (PostgREST's shapes).
function stubSupabase(observations: { status: number; body: unknown }) {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    seen.push(u.pathname);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/auth/v1/user') return json(200, { id: 'u-1', aud: 'authenticated', role: 'authenticated' });
    if (u.pathname === '/rest/v1/observations') return json(observations.status, observations.body);
    if (u.pathname === '/rest/v1/dwc_export_log') return json(201, []);
    return json(200, []);
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = real; } };
}

// supabase-js starts timers of its own; same as the api / enrich-taxon tests.
const loose = { sanitizeOps: false, sanitizeResources: false };

Deno.test({ name: 'export-dwca: a geography read as EWKB hex is exported, with the record license and its public point; a private profile is left out', ...loose, fn: async () => {
  withEnv();
  const stub = stubSupabase({ status: 200, body: [{
    id: 'o-1', observed_at: '2026-05-01T12:00:00Z', accuracy_m: 10, obscure_level: '5km',
    state_province: 'CDMX', habitat: null, establishment_means: null,
    location_public: '0101000020E610000093405CA839C958C0A1E62410176A3340',
    license: 'CC BY-NC 4.0', primary_taxon_id: 't-1', observer_id: 'u-1',
    taxa: { kingdom: 'Plantae', scientific_name: 'Quercus rugosa', taxon_rank: 'species' },
    identifications: [{ scientific_name: 'Quercus rugosa', confidence: 0.9, source: 'human', is_primary: true, is_research_grade: true }],
    users: { username: 'obs', profile_public: true, profile_privacy: { profile: 'public' }, observer_license: 'CC0' },
  }, {
    id: 'o-private', observed_at: '2026-05-02T12:00:00Z', accuracy_m: 10, obscure_level: 'none',
    state_province: 'CDMX', habitat: null, establishment_means: null,
    location_public: '0101000020E61000006666666666C658C06666666666663340',
    license: 'CC0', observer_id: 'u-2', taxa: null,
    identifications: [{ scientific_name: 'Quercus rugosa', confidence: 0.9, source: 'human', is_primary: true, is_research_grade: true }],
    users: { username: 'hidden', profile_public: false, profile_privacy: {}, observer_license: 'CC0' },
  }] });
  try {
    const res = await handler(new Request('http://localhost/?quality=all', { headers: { authorization: 'Bearer user-jwt' } }));
    assertEquals(res.status, 200);
    assertEquals(res.headers.get('x-rastrum-records'), '1');
    const zip = await JSZip.loadAsync(new Uint8Array(await res.arrayBuffer()));
    const tsv = await zip.file('occurrence.txt')!.async('string');
    const [header, row] = tsv.trim().split('\n');
    const rec = Object.fromEntries(header.split('\t').map((k, i) => [k, row.split('\t')[i]]));
    assertEquals(rec.license, 'http://creativecommons.org/licenses/by-nc/4.0/legalcode');
    assertEquals(rec.recordedBy, 'obs');
    assertEquals(res.headers.get('x-rastrum-license'), 'CC BY-NC 4.0');
    assertEquals(res.headers.get('access-control-expose-headers')?.includes('X-Rastrum-Records'), true);
    const eml = await zip.file('eml.xml')!.async('string');
    assertEquals(eml.includes('http://creativecommons.org/licenses/by-nc/4.0/legalcode'), true);
    assertEquals(Number(rec.decimalLatitude).toFixed(6), '19.414414');
    assertEquals(rec.informationWithheld !== '', true);
    assertEquals(Number(rec.coordinateUncertaintyInMeters) > 3000, true);
  } finally {
    stub.restore();
  }
} });

Deno.test('export-dwca: an unknown license is a 400', async () => {
  withEnv();
  const stub = stubSupabase({ status: 200, body: [] });
  try {
    const res = await handler(new Request('http://localhost/?license=GPL', { headers: { authorization: 'Bearer test-service-role-key' } }));
    assertEquals(res.status, 400);
    await res.body?.cancel();
  } finally {
    stub.restore();
  }
});

Deno.test({ name: 'export-dwca: a failed query is an error, not an empty archive', ...loose, fn: async () => {
  withEnv();
  const stub = stubSupabase({ status: 400, body: { code: '42703', message: 'column does not exist' } });
  try {
    const res = await handler(new Request('http://localhost/', { headers: { authorization: 'Bearer user-jwt' } }));
    assertEquals(res.status, 500);
    assertEquals(res.headers.get('content-type'), 'application/json');
    await res.body?.cancel();
  } finally {
    stub.restore();
  }
} });

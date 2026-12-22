import { assertEquals } from '@std/assert';
import type { SupabaseClient } from '@supabase/supabase-js';
import { nameSeenBy, pickAuthHeader, pickThreshold } from './sponsorship.ts';

Deno.test('pickAuthHeader: api_key uses x-api-key', () => {
  const fixture = 'sk-ant-api03-' + 'TEST_FIXTURE_NOT_A_REAL_SECRET';
  const h = pickAuthHeader('api_key', fixture) as Record<string, string>;
  assertEquals(h['x-api-key'], fixture);
  assertEquals(h['Authorization'], undefined);
});

Deno.test('pickAuthHeader: oauth_token uses Bearer', () => {
  const fixture = 'sk-ant-oat01-' + 'TEST_FIXTURE_NOT_A_REAL_SECRET';
  const h = pickAuthHeader('oauth_token', fixture) as Record<string, string>;
  assertEquals(h['Authorization'], 'Bearer ' + fixture);
  assertEquals(h['x-api-key'], undefined);
});

Deno.test('pickAuthHeader: includes anthropic-version', () => {
  const h = pickAuthHeader('api_key', 'x') as Record<string, string>;
  assertEquals(h['anthropic-version'], '2023-06-01');
});

Deno.test('pickThreshold: under 0.80 → null', () => {
  assertEquals(pickThreshold(0), null);
  assertEquals(pickThreshold(0.5), null);
  assertEquals(pickThreshold(0.79), null);
});

Deno.test('pickThreshold: 0.80–0.99 → 80', () => {
  assertEquals(pickThreshold(0.80), 80);
  assertEquals(pickThreshold(0.85), 80);
  assertEquals(pickThreshold(0.99), 80);
});

Deno.test('pickThreshold: ≥ 1.0 → 100', () => {
  assertEquals(pickThreshold(1.00), 100);
  assertEquals(pickThreshold(1.50), 100);
});

// A client whose can_see_facet() answers `seen`, and records what it was asked.
function facetClient(seen: boolean | null, error: unknown = null) {
  const calls: unknown[] = [];
  const client = { rpc: (fn: string, args: unknown) => { calls.push([fn, args]); return Promise.resolve({ data: seen, error }); } };
  return { client: client as unknown as SupabaseClient, calls };
}

Deno.test('nameSeenBy: the name only when the beneficiary lets the sponsor see it', async () => {
  const yes = facetClient(true);
  assertEquals(await nameSeenBy(yes.client, 'ben', 'spo', 'Ana Ruiz'), 'Ana Ruiz');
  assertEquals(yes.calls, [['can_see_facet', { target: 'ben', facet: 'real_name', viewer: 'spo' }]]);
  assertEquals(await nameSeenBy(facetClient(false).client, 'ben', 'spo', 'Ana Ruiz'), null);
});

Deno.test('nameSeenBy: no name when the check fails or there is none', async () => {
  assertEquals(await nameSeenBy(facetClient(true, { message: 'down' }).client, 'ben', 'spo', 'Ana Ruiz'), null);
  const none = facetClient(true);
  assertEquals(await nameSeenBy(none.client, 'ben', 'spo', null), null);
  assertEquals(none.calls, []);
});

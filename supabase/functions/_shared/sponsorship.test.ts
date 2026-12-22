import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { accountEmail, maybeNotifyThreshold, pickAuthHeader, pickThreshold } from './sponsorship.ts';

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

function authStub(result: { data: { user: { email?: string | null } | null }; error: unknown }, seen: string[]) {
  return {
    auth: { admin: { getUserById: (id: string) => { seen.push(id); return Promise.resolve(result); } } },
  } as unknown as SupabaseClient;
}

Deno.test('accountEmail: reads the address from the auth account', async () => {
  const seen: string[] = [];
  assertEquals(await accountEmail(authStub({ data: { user: { email: 'a@example.org' } }, error: null }, seen), 'u1'), 'a@example.org');
  assertEquals(seen, ['u1']);
});

Deno.test('accountEmail: null when the lookup fails or has no address', async () => {
  assertEquals(await accountEmail(authStub({ data: { user: null }, error: new Error('x') }, []), 'u1'), null);
  assertEquals(await accountEmail(authStub({ data: { user: { email: null } }, error: null }, []), 'u1'), null);
});

function notifyStub(lookupFails: boolean, inserts: string[]) {
  const rows: Record<string, unknown> = {
    sponsorships: { sponsor_id: 's1', beneficiary_id: 'b1', monthly_call_cap: 100 },
    users: { id: 's1', username: 'u', display_name: null },
  };
  return {
    from: (table: string) => ({
      select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: rows[table] ?? null }) }) }),
      insert: () => { inserts.push(table); return Promise.resolve({ error: { code: '23505', message: 'dup' } }); },
    }),
    auth: { admin: { getUserById: () => Promise.resolve(lookupFails
      ? { data: { user: null }, error: new Error('503') }
      : { data: { user: { email: 'a@example.org' } }, error: null }) } },
  } as unknown as SupabaseClient;
}

Deno.test('maybeNotifyThreshold: a failed address lookup leaves no monthly marker', async () => {
  const inserts: string[] = [];
  await maybeNotifyThreshold(notifyStub(true, inserts), 'sp1', 0.85);
  assertEquals(inserts, []);
});

Deno.test('maybeNotifyThreshold: with an address, the monthly marker is written first', async () => {
  const inserts: string[] = [];
  await maybeNotifyThreshold(notifyStub(false, inserts), 'sp1', 0.85);
  assertEquals(inserts, ['notifications_sent']);
});

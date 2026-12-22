/**
 * pool.approve refuses a pool on a Claude subscription token (it would
 * never serve: consume_pool_slot skips it) and writes nothing.
 */
import { assertEquals, assertRejects } from '@std/assert';
import { poolApproveHandler } from './handlers/pool-approve.ts';

const POOL = '55555555-5555-4555-8555-555555555555';

function fakeAdmin(credKind: string) {
  const writes: string[] = [];
  const rows: Record<string, unknown> = {
    sponsor_pools: { id: POOL, status: 'pending', deleted_at: null, credential_id: 'cred-1' },
    sponsor_credentials: { kind: credKind },
  };
  const admin = {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        single: () => Promise.resolve({ data: rows[table], error: null }),
        update: (patch: unknown) => {
          writes.push(`${table} ${JSON.stringify(patch)}`);
          const upd = { eq: () => upd, then: (r: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(r) };
          return upd;
        },
      };
      return chain;
    },
  };
  return { admin, writes };
}

Deno.test('pool.approve: a pool on a subscription token is refused, nothing written', async () => {
  const { admin, writes } = fakeAdmin('oauth_token');
  await assertRejects(
    // deno-lint-ignore no-explicit-any
    () => poolApproveHandler.execute(admin as any, { pool_id: POOL }, 'admin-1' as any, 'ok'),
    Error,
    'subscription token',
  );
  assertEquals(writes, []);
});

Deno.test('pool.approve: a pool on an API key is approved', async () => {
  const { admin, writes } = fakeAdmin('api_key');
  // deno-lint-ignore no-explicit-any
  await poolApproveHandler.execute(admin as any, { pool_id: POOL }, 'admin-1' as any, 'ok');
  assertEquals(writes.length, 1);
  assertEquals(writes[0].startsWith('sponsor_pools {"status":"active"'), true);
});

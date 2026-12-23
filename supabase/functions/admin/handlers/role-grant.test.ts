/**
 * role.grant writes through grant_role (the check and the write in one
 * step, under the admin-roster lock), never a direct insert or update; an
 * expiring grant that would leave no permanent admin is refused with a 409.
 */
import { assertEquals, assertRejects } from '@std/assert';
import { roleGrantHandler } from './role-grant.ts';
import { HttpError } from '../_shared/auth.ts';

const U = '44444444-4444-4444-8444-444444444444';
const ACTOR = { id: '55555555-5555-4555-8555-555555555555' } as never;

function fakeAdmin(rpcError: { message: string } | null) {
  const calls: string[] = [];
  const chain = {
    select: () => chain,
    eq: () => Promise.resolve({ data: [], error: null }),
    insert: () => { calls.push('insert'); return Promise.resolve({ error: null }); },
    update: () => { calls.push('update'); return chain; },
  };
  const admin = {
    from: () => chain,
    rpc: (name: string, args: unknown) => { calls.push(`rpc:${name}:${JSON.stringify(args)}`); return Promise.resolve({ data: null, error: rpcError }); },
  } as unknown as Parameters<typeof roleGrantHandler.execute>[0];
  return { admin, calls };
}

Deno.test('role.grant: one grant_role call, no direct insert or update', async () => {
  const { admin, calls } = fakeAdmin(null);
  const expires = '2027-01-01T00:00:00Z';
  await roleGrantHandler.execute(admin, { target_user_id: U, role: 'admin', expires_at: expires }, ACTOR, 'reason');
  assertEquals(calls.includes('insert') || calls.includes('update'), false);
  assertEquals(calls, [`rpc:grant_role:${JSON.stringify({ p_user: U, p_role: 'admin', p_expires_at: expires, p_granted_by: ACTOR.id })}`]);
});

Deno.test('role.grant: an expiring grant that would leave no permanent admin is a 409 that says what to do', async () => {
  const { admin } = fakeAdmin({ message: 'last_admin' });
  const err = await assertRejects(
    () => roleGrantHandler.execute(admin, { target_user_id: U, role: 'admin', expires_at: '2027-01-01T00:00:00Z' }, ACTOR, 'r'),
    HttpError,
  );
  assertEquals((err as HttpError).status, 409);
  assertEquals((err as HttpError).message.includes('with no expiry date first'), true);
});

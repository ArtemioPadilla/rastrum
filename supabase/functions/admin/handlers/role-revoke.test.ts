/**
 * role.revoke goes through revoke_role (the admin-roster lock and the
 * last-admin refusal), never a direct update; the last admin is refused
 * with a 409 that says what to do.
 */
import { assertEquals, assertRejects } from '@std/assert';
import { roleRevokeHandler } from './role-revoke.ts';
import { HttpError } from '../_shared/auth.ts';

const U = '44444444-4444-4444-8444-444444444444';

function fakeAdmin(rpcError: { message: string } | null) {
  const calls: string[] = [];
  const row = { user_id: U, role: 'admin', revoked_at: null };
  const chain = {
    select: () => chain,
    eq: () => chain,
    single: () => Promise.resolve({ data: row, error: null }),
    update: () => { calls.push('update'); return chain; },
  };
  const admin = {
    from: (t: string) => { calls.push(`from:${t}`); return chain; },
    rpc: (name: string, args: unknown) => { calls.push(`rpc:${name}:${JSON.stringify(args)}`); return Promise.resolve({ data: true, error: rpcError }); },
  } as unknown as Parameters<typeof roleRevokeHandler.execute>[0];
  return { admin, calls };
}

Deno.test('role.revoke: revokes through revoke_role, never a direct update', async () => {
  const { admin, calls } = fakeAdmin(null);
  await roleRevokeHandler.execute(admin, { target_user_id: U, role: 'admin' }, { id: 'a' } as never, 'reason');
  assertEquals(calls.includes('update'), false);
  assertEquals(calls.filter((c) => c.startsWith('rpc:')), [`rpc:revoke_role:${JSON.stringify({ p_user: U, p_role: 'admin' })}`]);
});

Deno.test('role.revoke: the last admin is refused with a 409 that says what to do', async () => {
  const { admin } = fakeAdmin({ message: 'last_admin' });
  const err = await assertRejects(
    () => roleRevokeHandler.execute(admin, { target_user_id: U, role: 'admin' }, { id: 'a' } as never, 'reason'),
    HttpError,
  );
  assertEquals((err as HttpError).status, 409);
  assertEquals((err as HttpError).message.includes('admin role'), true);
});

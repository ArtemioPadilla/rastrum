/**
 * user.detail: the values read go back to the caller in `result`; the
 * audit row (`after`) records which fields were read, never their values.
 */
import { assertEquals } from '@std/assert';
import { USER_DETAIL_FIELDS_READ, userDetailHandler } from './user-detail.ts';

const ID = '44444444-4444-4444-8444-444444444444';
const EMAIL = ['someone', 'mail.test'].join('@');

function fakeAdmin() {
  const user = {
    id: ID, email: EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z',
    last_sign_in_at: '2026-12-01T00:00:00Z',
    identities: [{ provider: 'github', identity_data: { email: EMAIL }, created_at: '2026-01-01T00:00:00Z', last_sign_in_at: null }],
  };
  return {
    auth: { admin: {
      getUserById: () => Promise.resolve({ data: { user }, error: null }),
      listUsers: () => Promise.resolve({ data: { users: [user] }, error: null }),
    } },
  } as unknown as Parameters<typeof userDetailHandler.execute>[0];
}

Deno.test('user.detail: the caller gets the values; the audit row only which fields were read', async () => {
  const out = await userDetailHandler.execute(fakeAdmin(), { user_id: ID }, 'admin-1', 'r');
  const result = out.result as { email: string; identities: Array<{ email: string }> };
  assertEquals(result.email, EMAIL);
  assertEquals(result.identities[0].email, EMAIL);
  assertEquals(out.after, { fields_read: [...USER_DETAIL_FIELDS_READ], identities: 1 });
  assertEquals(JSON.stringify(out.after).includes(EMAIL), false);
  assertEquals(out.target, { type: 'user', id: ID });
});

Deno.test('user.detail: an unknown email is not repeated in the error', async () => {
  let msg = '';
  try {
    await userDetailHandler.execute(fakeAdmin(), { email: ['nobody', 'mail.test'].join('@') }, 'admin-1', 'r');
  } catch (e) { msg = (e as Error).message; }
  assertEquals(msg, 'No user found with that email');
});

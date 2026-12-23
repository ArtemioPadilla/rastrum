import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';
import { HttpError } from '../_shared/auth.ts';

const RoleRevokePayload = z.object({
  target_user_id: z.string().uuid(),
  role: z.enum(['admin', 'moderator', 'expert', 'researcher']),
});
type RoleRevokePayload = z.infer<typeof RoleRevokePayload>;

export const roleRevokeHandler: ActionHandler<RoleRevokePayload> = {
  op: 'role_revoke',
  requiredRole: 'admin',
  payloadSchema: RoleRevokePayload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin
      .from('user_roles')
      .select('*')
      .eq('user_id', payload.target_user_id)
      .eq('role', payload.role)
      .single();
    assertBeforeRead('role.revoke', beforeErr);

    if (!before) {
      return {
        before: null,
        after: null,
        target: { type: 'user', id: payload.target_user_id },
      };
    }

    // revoke_role takes the admin-roster lock and refuses the last admin, so
    // a revoke and an account deletion at the same moment cannot leave none.
    const { error } = await admin.rpc('revoke_role', { p_user: payload.target_user_id, p_role: payload.role });
    if (error?.message === 'last_admin') {
      throw new HttpError(409, 'This is the last admin without an expiry date. Give another person the admin role without one first.');
    }
    if (error) throw new Error(`role.revoke: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('user_roles')
      .select('*')
      .eq('user_id', payload.target_user_id)
      .eq('role', payload.role)
      .single();
    const after = afterSnapshot(afterRow, afterErr);

    return {
      before,
      after,
      target: { type: 'user', id: payload.target_user_id },
    };
  },
};

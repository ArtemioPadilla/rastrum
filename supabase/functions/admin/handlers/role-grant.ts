import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Actor, UserRole } from '../_shared/auth.ts';
import type { AuditOp } from '../_shared/audit.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';
import { HttpError } from '../_shared/auth.ts';

export interface ActionResult {
  before: unknown;
  after: unknown;
  target: { type: string; id: string };
  result?: unknown;
}

export interface ActionHandler<TPayload = unknown> {
  op: AuditOp;
  requiredRole: UserRole;
  payloadSchema: z.ZodType<TPayload>;
  /** Gated by the two-person rule: the action must be in IRREVERSIBLE_OPS (tested). */
  irreversible?: boolean;
  execute: (admin: SupabaseClient, payload: TPayload, actor: Actor, reason: string) => Promise<ActionResult>;
}

const RoleGrantPayload = z.object({
  target_user_id: z.string().uuid(),
  role: z.enum(['admin', 'moderator', 'expert', 'researcher']),
  expires_at: z.string().datetime().optional(),
});
type RoleGrantPayload = z.infer<typeof RoleGrantPayload>;

export const roleGrantHandler: ActionHandler<RoleGrantPayload> = {
  op: 'role_grant',
  requiredRole: 'admin',
  payloadSchema: RoleGrantPayload,
  async execute(admin, payload, actor, _reason) {
    const { data: before, error: beforeErr } = await admin
      .from('user_roles')
      .select('*')
      .eq('user_id', payload.target_user_id);
    assertBeforeRead('role.grant', beforeErr);

    // One step in grant_role: a fresh grant, a re-grant after a soft-revoke
    // (revoked_at cleared) or a change of expiry, keeping the original
    // granted_at / granted_by. expires_at NULL = permanent. An expiring
    // admin grant is refused unless another person holds admin without an
    // expiry, under the admin-roster lock.
    const { error } = await admin.rpc('grant_role', {
      p_user: payload.target_user_id,
      p_role: payload.role,
      p_expires_at: payload.expires_at ?? null,
      p_granted_by: actor.id,
    });
    if (error?.message === 'last_admin') {
      throw new HttpError(409, 'This would leave no admin without an expiry date. Give another person the admin role without one first.');
    }
    if (error) throw new Error(`role.grant: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('user_roles')
      .select('*')
      .eq('user_id', payload.target_user_id);
    const after = afterSnapshot(afterRow, afterErr);

    return {
      before,
      after,
      target: { type: 'user', id: payload.target_user_id },
    };
  },
};

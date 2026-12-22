import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Actor, UserRole } from '../_shared/auth.ts';
import type { AuditOp } from '../_shared/audit.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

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

    // Existing row dictates whether this is a fresh grant, a re-grant after
    // a soft-revoke, or an extension of an active grant. We preserve the
    // original granted_at / granted_by on every conflict so audit history
    // is intact. expires_at NULL = permanent; a future timestamp = bounded
    // grant that auto_revoke_expired_roles() will sweep daily. The grant
    // also clears revoked_at so a re-grant after a soft-revoke is supported.
    const existing = (before ?? []).find(r => r.role === payload.role);
    const expiresAt = payload.expires_at ?? null;

    if (existing) {
      const { error } = await admin
        .from('user_roles')
        .update({
          expires_at:         expiresAt,
          revoked_at:         null,
          auto_revoke_reason: null,
        })
        .eq('user_id', payload.target_user_id)
        .eq('role', payload.role);
      if (error) throw new Error(`role.grant (extend): ${error.message}`);
    } else {
      const { error } = await admin
        .from('user_roles')
        .insert({
          user_id:    payload.target_user_id,
          role:       payload.role,
          granted_at: new Date().toISOString(),
          granted_by: actor.id,
          expires_at: expiresAt,
        });
      if (error) throw new Error(`role.grant (insert): ${error.message}`);
    }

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

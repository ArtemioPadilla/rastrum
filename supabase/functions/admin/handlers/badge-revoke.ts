import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Actor } from '../_shared/auth.ts';
import type { ActionHandler, ActionResult } from './role-grant.ts';
import { assertBeforeRead } from '../_shared/snapshot.ts';

const Payload = z.object({
  target_user_id: z.string().uuid(),
  badge_key: z.string().min(1),
});
type Payload = z.infer<typeof Payload>;

export const badgeRevokeHandler: ActionHandler<Payload> = {
  op: 'badge_revoke',
  requiredRole: 'admin',
  payloadSchema: Payload,
  async execute(admin: SupabaseClient, payload: Payload, _actor: Actor, _reason: string): Promise<ActionResult> {
    const { data: before, error: beforeErr } = await admin
      .from('user_badges')
      .select('*')
      .eq('user_id', payload.target_user_id)
      .eq('badge_key', payload.badge_key)
      .maybeSingle();
    assertBeforeRead('badge.revoke', beforeErr);

    const { error } = await admin
      .from('user_badges')
      .delete()
      .eq('user_id', payload.target_user_id)
      .eq('badge_key', payload.badge_key);

    if (error) throw new Error(`badge.revoke: ${error.message}`);

    return {
      before,
      after: null,
      target: { type: 'user', id: payload.target_user_id },
    };
  },
};

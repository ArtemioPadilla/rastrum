import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Actor } from '../_shared/auth.ts';
import type { ActionHandler, ActionResult } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({
  target_user_id: z.string().uuid(),
  badge_key: z.string().min(1),
});
type Payload = z.infer<typeof Payload>;

export const badgeAwardManualHandler: ActionHandler<Payload> = {
  op: 'badge_award_manual',
  requiredRole: 'admin',
  payloadSchema: Payload,
  async execute(admin: SupabaseClient, payload: Payload, _actor: Actor, _reason: string): Promise<ActionResult> {
    const { data: before, error: beforeErr } = await admin
      .from('user_badges')
      .select('*')
      .eq('user_id', payload.target_user_id)
      .eq('badge_key', payload.badge_key)
      .maybeSingle();
    assertBeforeRead('badge.award_manual', beforeErr);

    const { error } = await admin
      .from('user_badges')
      .upsert(
        {
          user_id: payload.target_user_id,
          badge_key: payload.badge_key,
          awarded_at: new Date().toISOString(),
          revoked_at: null,
        },
        { onConflict: 'user_id,badge_key', ignoreDuplicates: true },
      );

    if (error) throw new Error(`badge.award_manual: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('user_badges')
      .select('*')
      .eq('user_id', payload.target_user_id)
      .eq('badge_key', payload.badge_key)
      .maybeSingle();
    const after = afterSnapshot(afterRow, afterErr);

    return {
      before,
      after,
      target: { type: 'user', id: payload.target_user_id },
    };
  },
};

import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({
  pool_id: z.string().uuid(),
});
type Payload = z.infer<typeof Payload>;

// A new platform pool is created 'pending' (sponsor_pools_client_insert_guard)
// and serves nobody until an admin approves it here.
export const poolApproveHandler: ActionHandler<Payload> = {
  op: 'pool_approve',
  requiredRole: 'admin',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin
      .from('sponsor_pools')
      .select('id, status, deleted_at')
      .eq('id', payload.pool_id)
      .single();
    if (beforeErr || !before) throw new Error('pool.approve: target not found');
    if ((before as { deleted_at: string | null }).deleted_at) throw new Error('pool.approve: pool is deleted');
    if ((before as { status: string }).status !== 'pending') throw new Error('pool.approve: pool is not pending');

    const { error } = await admin
      .from('sponsor_pools')
      .update({ status: 'active', updated_at: new Date().toISOString() })
      .eq('id', payload.pool_id)
      .eq('status', 'pending');
    if (error) throw new Error(`pool.approve: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('sponsor_pools')
      .select('id, status, deleted_at')
      .eq('id', payload.pool_id)
      .single();
    const after = afterSnapshot(afterRow, afterErr);

    return {
      before,
      after,
      target: { type: 'sponsor_pool', id: payload.pool_id },
    };
  },
};

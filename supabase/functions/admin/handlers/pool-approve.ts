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
      .select('id, status, deleted_at, credential_id')
      .eq('id', payload.pool_id)
      .single();
    if (beforeErr || !before) throw new Error('pool.approve: target not found');
    if ((before as { deleted_at: string | null }).deleted_at) throw new Error('pool.approve: pool is deleted');
    if ((before as { status: string }).status !== 'pending') throw new Error('pool.approve: pool is not pending');

    // A pool on a Claude subscription token would never serve (consume_pool_slot skips it).
    const { data: cred, error: credErr } = await admin
      .from('sponsor_credentials')
      .select('kind')
      .eq('id', (before as { credential_id: string }).credential_id)
      .single();
    if (credErr || !cred) throw new Error('pool.approve: could not read the pool credential');
    if ((cred as { kind: string }).kind === 'oauth_token') {
      throw new Error('pool.approve: the credential is a Claude subscription token; an API key is needed');
    }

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

import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({ comment_id: z.string().uuid() });
type Payload = z.infer<typeof Payload>;

export const commentUnhideHandler: ActionHandler<Payload> = {
  op: 'comment_unhide',
  requiredRole: 'moderator',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin.from('observation_comments').select('id, deleted_at, locked').eq('id', payload.comment_id).single();
    assertBeforeRead('comment.unhide', beforeErr);
    if (!before) throw new Error('comment.unhide: target not found');
    const { error } = await admin.from('observation_comments').update({ deleted_at: null }).eq('id', payload.comment_id);
    if (error) throw new Error(`comment.unhide: ${error.message}`);
    const { data: afterRow, error: afterErr } = await admin.from('observation_comments').select('id, deleted_at, locked').eq('id', payload.comment_id).single();
    const after = afterSnapshot(afterRow, afterErr);
    return { before, after, target: { type: 'comment', id: payload.comment_id } };
  },
};

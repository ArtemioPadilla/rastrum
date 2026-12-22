import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({ report_id: z.string().uuid() });
type Payload = z.infer<typeof Payload>;

export const reportDismissHandler: ActionHandler<Payload> = {
  op: 'report_dismissed',
  requiredRole: 'moderator',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin.from('reports').select('*').eq('id', payload.report_id).single();
    assertBeforeRead('report.dismiss', beforeErr);
    if (!before) throw new Error('report.dismiss: target not found');
    const { error } = await admin.from('reports').update({ status: 'dismissed' }).eq('id', payload.report_id);
    if (error) throw new Error(`report.dismiss: ${error.message}`);
    const { data: afterRow, error: afterErr } = await admin.from('reports').select('*').eq('id', payload.report_id).single();
    const after = afterSnapshot(afterRow, afterErr);
    return { before, after, target: { type: 'report', id: payload.report_id } };
  },
};

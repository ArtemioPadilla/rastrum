import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({ report_id: z.string().uuid() });
type Payload = z.infer<typeof Payload>;

export const reportResolveHandler: ActionHandler<Payload> = {
  op: 'report_resolved',
  requiredRole: 'moderator',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: readError } = await admin.from('reports').select('*').eq('id', payload.report_id).maybeSingle();
    // A failed read is not "the report is gone": throw so the dispatcher reports it.
    if (readError) throw new Error(`report.resolve: ${readError.message}`);
    // Report already gone (cascade-deleted with its target, or previously purged).
    // Treat as already resolved — write the audit row so the action is on record
    // and return success rather than throwing into function_errors.
    if (!before) {
      return {
        before: null,
        after: null,
        target: { type: 'report', id: payload.report_id },
        result: { note: 'report not found; treated as already resolved' },
      };
    }
    const { error } = await admin.from('reports').update({ status: 'resolved' }).eq('id', payload.report_id);
    if (error) throw new Error(`report.resolve: ${error.message}`);
    const { data: afterRow, error: afterErr } = await admin.from('reports').select('*').eq('id', payload.report_id).maybeSingle();
    const after = afterSnapshot(afterRow, afterErr);
    return { before, after, target: { type: 'report', id: payload.report_id } };
  },
};

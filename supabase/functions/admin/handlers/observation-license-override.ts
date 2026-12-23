import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({
  observation_id: z.string().uuid(),
  license: z.enum(['CC BY 4.0', 'CC BY-NC 4.0', 'CC0']),
});
type Payload = z.infer<typeof Payload>;

export const observationLicenseOverrideHandler: ActionHandler<Payload> = {
  op: 'observation_license_override',
  requiredRole: 'admin',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin
      .from('observations')
      .select('id, license')
      .eq('id', payload.observation_id)
      .single();
    assertBeforeRead('observation.license_override', beforeErr);

    const { error } = await admin
      .from('observations')
      .update({ license: payload.license })
      .eq('id', payload.observation_id);
    if (error) throw new Error(`observation.license_override: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('observations')
      .select('id, license')
      .eq('id', payload.observation_id)
      .single();
    const after = afterSnapshot(afterRow, afterErr);

    return {
      before,
      after,
      target: { type: 'observation', id: payload.observation_id },
    };
  },
};

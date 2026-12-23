import { z } from 'zod';
import type { ActionHandler } from './role-grant.ts';
import { assertBeforeRead, afterSnapshot } from '../_shared/snapshot.ts';

const Payload = z.object({
  observation_id: z.string().uuid(),
  obscure_level: z.enum(['none', '1km', '0.1deg', '0.2deg', '5km', 'full']),
});
type Payload = z.infer<typeof Payload>;

export const observationObscureHandler: ActionHandler<Payload> = {
  op: 'observation_obscure',
  requiredRole: 'admin',
  payloadSchema: Payload,
  async execute(admin, payload, _actor, _reason) {
    const { data: before, error: beforeErr } = await admin
      .from('observations')
      .select('id, obscure_level, obscure_level_requested, location_obscured')
      .eq('id', payload.observation_id)
      .single();
    assertBeforeRead('observation.obscure', beforeErr);

    // The requested level is what the admin sets; the stored level is the
    // strictest of it and the taxon's (observation_location_privacy), so a
    // sensitive taxon's observation cannot be set looser than its taxon.
    const { error } = await admin
      .from('observations')
      .update({ obscure_level: payload.obscure_level, obscure_level_requested: payload.obscure_level })
      .eq('id', payload.observation_id);
    if (error) throw new Error(`observation.obscure: ${error.message}`);

    const { data: afterRow, error: afterErr } = await admin
      .from('observations')
      .select('id, obscure_level, obscure_level_requested, location_obscured')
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

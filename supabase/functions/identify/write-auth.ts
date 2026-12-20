/**
 * Who may make `identify` write a result onto an observation.
 *
 * identify writes with the service role (taxa upsert +
 * upsert_primary_identification), where auth.uid() is NULL, so the RPC's own
 * ownership check treats the call as trusted. Before this gate any caller,
 * anonymous included, could pass someone else's observation_id and replace
 * that observation's primary identification.
 *
 * Accepted writers:
 *   - a verified user JWT whose user is the observation's observer_id
 *     (signed-in clients; today they all send 'cascade-only', see PR body);
 *   - server-to-server callers holding the service-role key:
 *       retry-unidentified (no actor: the cron acts for the platform),
 *       api /identify and mcp identify_species, which act for a token user
 *       and pass actor_user_id, so that user must own the observation.
 * A missing observation row (upload before upsert) means: return the result,
 * write nothing. Anyone else asking about a real observation gets 403.
 */

export const CASCADE_ONLY = 'cascade-only';

export type ObserverLookup =
  | { found: true; observerId: string | null }
  | { found: false }
  | { error: true };

export type WriteDecision =
  | { kind: 'no_write' }                       // cascade-only: never writes
  | { kind: 'persist' }
  | { kind: 'skip'; reason: 'observation_not_found' | 'owner_lookup_failed' }
  | { kind: 'deny'; reason: 'unauthenticated' | 'not_owner' };

export interface WriteAuthInput {
  observationId: string;
  /** Bearer matched SUPABASE_SERVICE_ROLE_KEY (constant-time). */
  isServiceCaller: boolean;
  /** User id from a verified JWT, or null. */
  userId: string | null;
  /** For service callers acting for a token user (api, mcp). */
  actorUserId: string | null;
  lookupObserver: (observationId: string) => Promise<ObserverLookup>;
}

export async function decideIdentificationWrite(input: WriteAuthInput): Promise<WriteDecision> {
  if (input.observationId === CASCADE_ONLY) return { kind: 'no_write' };
  if (!input.isServiceCaller && !input.userId) return { kind: 'deny', reason: 'unauthenticated' };

  const requiredOwner = input.isServiceCaller ? input.actorUserId : input.userId;

  let row: ObserverLookup;
  try {
    row = await input.lookupObserver(input.observationId);
  } catch {
    row = { error: true };
  }
  if ('error' in row) return { kind: 'skip', reason: 'owner_lookup_failed' };
  if (!row.found) return { kind: 'skip', reason: 'observation_not_found' };

  if (requiredOwner === null) return { kind: 'persist' };
  return row.observerId === requiredOwner
    ? { kind: 'persist' }
    : { kind: 'deny', reason: 'not_owner' };
}

/** Constant-time string compare (length still leaks, as with any secret of
 *  fixed length). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

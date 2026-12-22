/**
 * The before/after rows an admin action records in admin_audit.
 *
 * supabase-js returns { error } instead of throwing, so a failed read used
 * to leave `before`/`after` null, which reads as "there was nothing". Now:
 *   - a failed `before` read stops the action before it writes
 *     (assertBeforeRead throws; "no row" is not a failure);
 *   - a failed `after` read, once the action is done, is recorded as such
 *     (afterSnapshot returns { snapshot_unavailable: true }): the action is
 *     not undone or reported as failed for it.
 */

export type ReadError = { message: string; code?: string; details?: string | null } | null;

export interface SnapshotUnavailable {
  snapshot_unavailable: true;
  /** Postgres / PostgREST error code, never the message. */
  code: string | null;
}

/**
 * .single() reports "no row" as PGRST116 ("The result contains 0 rows"):
 * that is not a failed read. PGRST116 for more than one row is.
 */
export function readFailed(error: ReadError): boolean {
  if (!error) return false;
  if (error.code !== 'PGRST116') return true;
  return !/\b0 rows\b/.test(`${error.details ?? ''} ${error.message}`);
}

/** Before an action writes: a failed read stops it. */
export function assertBeforeRead(op: string, error: ReadError): void {
  if (readFailed(error)) throw new Error(`${op}: could not read the target (${error?.code ?? 'no code'})`);
}

/** After the action: the row, or a marker that it could not be read. */
export function afterSnapshot<T>(data: T | null, error: ReadError): T | SnapshotUnavailable | null {
  if (readFailed(error)) return { snapshot_unavailable: true, code: error?.code ?? null };
  return data;
}

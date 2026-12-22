/**
 * PostgREST answers .single() / .maybeSingle() with PGRST116 both when no
 * row matched ("The result contains 0 rows") and when more than one did.
 * Only the first is "not found"; more than one row is a failed read.
 */
export type PostgrestError = { message: string; code?: string; details?: string | null } | null;

export function isNoRow(error: PostgrestError): boolean {
  return !!error && error.code === 'PGRST116' && /\b0 rows\b/.test(`${error.details ?? ''} ${error.message}`);
}

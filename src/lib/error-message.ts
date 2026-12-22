/**
 * A readable message for anything a `catch` or a supabase-js call can give
 * you. PostgREST and Auth errors are plain objects, not Error instances, so
 * `String(err)` shows "[object Object]"; this reads their `message` (then
 * `error_description`, `details`, `hint`, `code`) instead.
 */
const FIELDS = ['message', 'error_description', 'error', 'details', 'hint', 'code'] as const;

export function errorMessage(err: unknown, fallback = 'Unknown error'): string {
  if (typeof err === 'string') return err.trim() || fallback;
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    for (const k of FIELDS) {
      const v = o[k];
      if (typeof v === 'string' && v.trim()) return v;
      if (v && typeof v === 'object' && typeof (v as { message?: unknown }).message === 'string') {
        return (v as { message: string }).message;
      }
    }
  }
  if (err === null || err === undefined || err instanceof Error) return fallback;
  let s = '';
  try { s = String(err); } catch { /* no toString (Object.create(null)) */ }
  return s && s !== '[object Object]' ? s : fallback;
}

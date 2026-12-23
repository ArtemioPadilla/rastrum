/**
 * Why an export failed, in the kinds a person acts on differently: sign in
 * again, fix the dates or the bounding box, nothing can go in the archive,
 * check the connection, or try again. The page shows a sentence per kind.
 */
export type ExportFailure = 'sign_in' | 'bad_filter' | 'empty' | 'offline' | 'other';

export class ExportError extends Error {
  constructor(readonly kind: ExportFailure, detail = kind) { super(detail); }
}

/** The kind for an export-dwca response that was not OK. */
export function exportFailureForStatus(status: number): ExportFailure {
  if (status === 401) return 'sign_in';
  if (status === 400) return 'bad_filter';
  return 'other';
}

export function exportFailure(err: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): ExportFailure {
  if (err instanceof ExportError) return err.kind;
  if (!online) return 'offline';
  const msg = err instanceof Error ? err.message : '';
  if (err instanceof TypeError && /fetch|network|load failed/i.test(msg)) return 'offline';
  return 'other';
}

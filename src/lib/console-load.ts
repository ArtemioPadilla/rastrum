/**
 * Shared by the console overviews: a count that failed to load is unknown
 * ("—"), never 0, and a failed load shows the load error with "Try again".
 */
import { hideLoadError, logLoadFailure, showLoadError } from './load-error';

/** A head-count result's number, or null when the read failed (the error goes to `onError`). */
export function countOrNull(r: { count: number | null; error: unknown }, onError: (err: unknown) => void): number | null {
  if (r.error) { onError(r.error); return null; }
  return r.count ?? 0;
}

/** "—" for an unknown number. */
export function dash(n: number | null): string {
  return n === null ? '—' : String(n);
}

/** Run `load`; when it fails, say so in `el` and let "Try again" run it again. */
export async function runWithRetry(el: HTMLElement | null, what: string, load: () => Promise<void>): Promise<void> {
  const run = async (): Promise<void> => {
    hideLoadError(el);
    try {
      await load();
    } catch (err) {
      logLoadFailure(what, err);
      showLoadError(el, run);
    }
  };
  await run();
}

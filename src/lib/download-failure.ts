import { downloadFailureKind, errorCode, type DownloadFailure } from './load-error';

/** A sentence for each kind of download failure; `other` is the fallback. */
export type DownloadFailureText = Partial<Record<DownloadFailure, string>>;

/**
 * The sentence to show for a failed download, never the error's own text;
 * the error's code goes to the console. Its own module so a page can load
 * it only when a download fails.
 */
export function downloadFailureText(what: string, err: unknown, text: DownloadFailureText): string {
  const kind = downloadFailureKind(err);
  if (kind !== 'cancelled') console.warn(`[rastrum] ${what} failed (${errorCode(err)})`);
  return text[kind] ?? text.other ?? '';
}

/** Puts the sentence for a failed download in `el`, from its data-failure-text JSON. */
export function showDownloadFailure(el: HTMLElement | null, what: string, err: unknown): void {
  if (!el) return;
  let text: DownloadFailureText = {};
  try { text = JSON.parse(el.dataset.failureText ?? '{}'); } catch { /* keep empty */ }
  el.textContent = downloadFailureText(what, err, text);
}

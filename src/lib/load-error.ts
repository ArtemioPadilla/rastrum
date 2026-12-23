/**
 * Shows and hides a <LoadError> block (src/components/LoadError.astro).
 * The block carries its own translated text; nothing from the error itself
 * reaches the page. A failure is logged with the query's error code only:
 * no message, row or user data.
 */

type Retry = () => void | Promise<unknown>;

/** Shows the block; its button hides it again and runs `retry`. */
export function showLoadError(el: HTMLElement | null, retry?: Retry): void {
  if (!el) return;
  el.classList.remove('hidden');
  const btn = el.querySelector<HTMLButtonElement>('[data-load-error-retry]');
  if (!btn) return;
  btn.classList.toggle('hidden', !retry);
  btn.onclick = retry
    ? () => {
        hideLoadError(el);
        void Promise.resolve().then(retry).catch(() => showLoadError(el, retry));
      }
    : null;
}

export function hideLoadError(el: HTMLElement | null): void {
  el?.classList.add('hidden');
}

/** The error's code for a log line (PostgREST / Postgres / HTTP), never its message. */
export function errorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const o = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof o.code === 'string' && /^[A-Z0-9_]{1,12}$/i.test(o.code)) return o.code;
    if (typeof o.status === 'number') return `HTTP ${o.status}`;
    if (typeof o.name === 'string' && /^[A-Za-z]{1,40}$/.test(o.name)) return o.name;
  }
  return 'unknown';
}

/** One warn line naming what failed and the error code, nothing else. */
export function logLoadFailure(what: string, err: unknown): void {
  console.warn(`[rastrum] ${what} failed to load (${errorCode(err)})`);
}

/**
 * Shows the block and resolves when the person presses "Try again" (the
 * block hides again). For loads that sit in the middle of a longer setup:
 * `for (;;) { try { rows = await load(); break; } catch { await waitForRetry(el); } }`
 */
export function waitForRetry(el: HTMLElement | null): Promise<void> {
  return new Promise((resolve) => {
    if (!el) return; // nowhere to ask: the load stays failed
    showLoadError(el, () => resolve());
  });
}

export type DownloadFailure = 'cancelled' | 'no_webgpu' | 'no_storage' | 'unavailable' | 'other';

/**
 * Why a model or map download failed, from the loaders' own errors: a
 * cancel, a browser that can't do it (retrying won't help), a download the
 * operator hasn't set up, or anything else (worth retrying).
 */
export function downloadFailureKind(err: unknown): DownloadFailure {
  const name = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (name === 'AbortError' || /\bcancel+ed\b/i.test(msg)) return 'cancelled';
  if (/WebGPU not available/i.test(msg)) return 'no_webgpu';
  if (/Cache API is not available/i.test(msg)) return 'no_storage';
  if (/URL is not configured|model_not_bundled/i.test(msg)) return 'unavailable';
  return 'other';
}

/** A sentence for each kind of download failure; `other` is the fallback. */
export type DownloadFailureText = Partial<Record<DownloadFailure, string>>;

/**
 * The sentence to show for a failed download, never the error's own text;
 * the error's code goes to the console.
 */
export function downloadFailureText(what: string, err: unknown, text: DownloadFailureText): string {
  const kind = downloadFailureKind(err);
  if (kind !== 'cancelled') console.warn(`[rastrum] ${what} failed (${errorCode(err)})`);
  return text[kind] ?? text.other ?? '';
}

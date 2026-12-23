/**
 * Plain sentences for the moments the observe flow can lose something:
 * an observation that could not be written to this device, and a file the
 * server refused for good (the observation syncs without it). Never the
 * error's own text; the code goes to the console.
 */
import { t } from '../i18n/utils';
import { downloadFailureKind, errorCode } from './load-error';
import type { MediaRejectedDetail } from './sync-events';

type Lang = 'en' | 'es';

const pageLang = (): Lang =>
  typeof document !== 'undefined' && document.documentElement.lang === 'es' ? 'es' : 'en';

/** Why writing to the outbox failed: a full device, or anything else. */
export function saveFailureKind(err: unknown): 'storage_full' | 'other' {
  const name = err && typeof err === 'object' ? (err as { name?: unknown; inner?: { name?: unknown } }) : null;
  const names = [name?.name, name?.inner?.name];
  const msg = err instanceof Error ? err.message : '';
  if (names.includes('QuotaExceededError') || /quota/i.test(msg)) return 'storage_full';
  return 'other';
}

/** The sentence for a failed save; the form keeps everything entered. */
export function saveFailedMessage(err: unknown, lang: Lang = pageLang()): string {
  console.warn(`[rastrum] observation save failed (${errorCode(err)})`);
  const o = t(lang).observe as unknown as Record<string, string>;
  return saveFailureKind(err) === 'storage_full' ? o.save_failed_storage_full : o.save_failed;
}

/** The sentence for a file the server refused for good. */
export function mediaRejectedMessage(reason: MediaRejectedDetail['reason'], lang: Lang = pageLang()): string {
  const o = t(lang).observe as unknown as Record<string, string>;
  if (reason === 'location') return o.media_rejected_location;
  return reason === 'too_large' ? o.media_rejected_too_large : o.media_rejected_unsupported;
}

/** An observation waiting to upload became a draft for lack of a place: say so, with the way to add it. */
export async function notifyNeedsPlace(id: string, lang: Lang = pageLang()): Promise<void> {
  if (typeof document === 'undefined') return;
  const o = t(lang).observe as unknown as Record<string, string>;
  const [{ showToast }, { addPlaceHref }] = await Promise.all([import('./toast'), import('./draft-place')]);
  showToast({ message: o.draft_place_became, variant: 'info', durationMs: 0, link: { href: addPlaceHref(id, lang), label: o.draft_place_add } });
}

/** Tell the person a file did not upload (it stays on this device). */
export async function notifyMediaRejected(reason: MediaRejectedDetail['reason']): Promise<void> {
  if (typeof document === 'undefined') return;
  const { showToast } = await import('./toast');
  showToast({ message: mediaRejectedMessage(reason), variant: 'error', durationMs: 10_000 });
}

/**
 * The sentence for an on-device step that failed (identification, the notes
 * helpers): a cancel, a browser that can't run it (retrying won't help), or
 * the fallback sentence. Never the error's own text.
 */
export function localStepFailedMessage(err: unknown, fallback: 'identify' | 'action', lang: Lang = pageLang()): string {
  console.warn(`[rastrum] ${fallback === 'identify' ? 'identification' : 'on-device step'} failed (${errorCode(err)})`);
  const tr = t(lang);
  const c = tr.common as unknown as Record<string, string>;
  switch (downloadFailureKind(err)) {
    case 'cancelled': return c.download_cancelled;
    case 'no_webgpu': return c.download_no_webgpu;
    case 'no_storage': return c.download_no_storage;
    case 'unavailable': return c.download_unavailable;
    default: return fallback === 'identify' ? (tr.observe as unknown as Record<string, string>).identify_failed : c.action_error;
  }
}

/** The sentence for an identification that failed (on-device or cloud). */
export function identifyFailedMessage(err: unknown, lang: Lang = pageLang()): string {
  if (err instanceof Error && err.name === 'LocationNotClearedError') {
    return (t(lang).observe as unknown as Record<string, string>).identify_location_unclearable;
  }
  return localStepFailedMessage(err, 'identify', lang);
}

/** "Saved here, not uploaded yet": the reason goes to the console only. */
export function savedNotUploadedMessage(reason: unknown, lang: Lang = pageLang()): string {
  console.warn(`[rastrum] observation saved, upload pending (${errorCode(reason)})`);
  return (t(lang).observe as unknown as Record<string, string>).saved_not_uploaded;
}

/** A plain "that didn't go through" for a local action (no download reasons). */
export function actionFailedMessage(err: unknown, lang: Lang = pageLang()): string {
  console.warn(`[rastrum] action failed (${errorCode(err)})`);
  return (t(lang).common as unknown as Record<string, string>).action_error;
}

/**
 * What Observe took over from the classic form, loaded only when it runs:
 * the save-time range check (#742) and the EXIF-only photo praise (#733).
 */
import { checkOutlier, formatDistanceKm } from './outlier-alert';
import { CONFIRM_DIALOG_ID, openConfirmDialog } from './confirm-dialog';
import { pickPraise, type PraiseKey } from './photo-praise';
import { t } from '../i18n/utils';

const tr = () => t(document.documentElement.lang === 'es' ? 'es' : 'en');

/** 'save': nothing to ask. 'extension': confirmed far record. 'review': keep the form. */
export type RangeCheckResult = 'save' | 'extension' | 'review';

/**
 * Asks once when the record is far outside the species' known range. It
 * never holds a save: no species or location, offline, a lookup slower
 * than `timeoutMs`, a failed lookup or a missing dialog all count as
 * "nothing to ask".
 */
export async function checkRangeBeforeSave(
  scientificName: string,
  loc: { lat: number; lng: number } | null,
  timeoutMs = 2500,
): Promise<RangeCheckResult> {
  if (!scientificName || !loc || !navigator.onLine || !document.getElementById(CONFIRM_DIALOG_ID)) return 'save';
  const verdict = await Promise.race([
    checkOutlier({ scientificName, lat: loc.lat, lng: loc.lng }),
    new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
  ]).catch(() => null);
  if (verdict?.kind !== 'outlier') return 'save';
  const km = formatDistanceKm(verdict.distanceKm);
  const s = tr().observe.outlier;
  const ok = await openConfirmDialog({
    title: s.title.replace('{km}', km),
    message: s.message.replace('{km}', km),
    confirmLabel: s.confirm,
    cancelLabel: s.review,
  });
  return ok ? 'extension' : 'review';
}

let praiseRun = 0;

/**
 * One honest line for the first photo in `files`, from its EXIF camera
 * settings only. No files (a new observation), no photo, no EXIF or
 * nothing worth saying: the line stays hidden. A later call wins over a
 * slower earlier one.
 */
export async function showPhotoPraise(
  files?: ReadonlyArray<{ kind: string; file: File }>,
): Promise<void> {
  const el = document.getElementById('obs2-photo-praise');
  if (!el) return;
  const run = ++praiseRun;
  el.classList.add('hidden');
  const file = files?.find((f) => f.kind === 'photo')?.file;
  if (!file) return;
  let key: PraiseKey | null = null;
  try {
    const { parse } = await import('exifr');
    key = pickPraise(await parse(file, { tiff: true, exif: true }) as Record<string, unknown> | undefined);
  } catch { /* unreadable EXIF: say nothing */ }
  const label = key ? (tr().upload.praise as Record<PraiseKey, string>)[key] : '';
  if (run !== praiseRun || !label) return;
  el.textContent = label;
  el.classList.remove('hidden');
}

/** Everything Observe does when its photos change: praise and the repeat check. */
export function onPhotos(files?: ReadonlyArray<{ kind: string; file: File }>): void {
  void showPhotoPraise(files);
  void import('./observe-duplicate').then((m) => m.checkDuplicatePhoto(files)).catch(() => {});
}

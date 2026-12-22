/**
 * Observe's save-time range check (#742, ported from the classic form),
 * loaded only when a save has a species and a location. Asks once when the
 * record is far outside the species' known range. It never holds a save:
 * a lookup slower than `timeoutMs`, a failed lookup or a missing dialog
 * all count as "nothing to ask".
 */
import { checkOutlier, formatDistanceKm } from './outlier-alert';
import { CONFIRM_DIALOG_ID, openConfirmDialog } from './confirm-dialog';

export interface RangeCheckStrings { title: string; message: string; confirm: string; review: string }

/** 'save': nothing to ask. 'extension': confirmed far record. 'review': keep the form. */
export type RangeCheckResult = 'save' | 'extension' | 'review';

export async function checkRangeBeforeSave(
  scientificName: string,
  lat: number,
  lng: number,
  s: RangeCheckStrings,
  timeoutMs = 2500,
): Promise<RangeCheckResult> {
  if (!document.getElementById(CONFIRM_DIALOG_ID)) return 'save';
  const verdict = await Promise.race([
    checkOutlier({ scientificName, lat, lng }),
    new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
  ]).catch(() => null);
  if (verdict?.kind !== 'outlier') return 'save';
  const km = formatDistanceKm(verdict.distanceKm);
  const ok = await openConfirmDialog({
    title: s.title.replace('{km}', km),
    message: s.message.replace('{km}', km),
    confirmLabel: s.confirm,
    cancelLabel: s.review,
  });
  return ok ? 'extension' : 'review';
}

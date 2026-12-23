/**
 * Promise-based wrapper around the global PhotoCropModal. The modal
 * lives in `BaseLayout.astro` and listens for `rastrum:cropmodal-open`;
 * it emits `rastrum:cropmodal-result` when the user resolves it.
 */

export type CropResult =
  | { kind: 'use'; file: File }
  | { kind: 'skip'; file: File }
  | { kind: 'cancel' };

/**
 * Open the global crop modal for `file`. Resolves once the user
 * confirms ("use"), keeps the original ("skip"), or backs out
 * ("cancel"). Resolves immediately with `{ kind: 'skip', file }` when
 * the modal isn't mounted (graceful fallback for SSR / missing
 * BaseLayout) or another photo's crop is still open.
 */
/** Answers the open still waiting, if any. */
let settlePending: ((r: CropResult) => void) | null = null;

export function openCropModal(file: File): Promise<CropResult> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined') {
      resolve({ kind: 'skip', file });
      return;
    }
    const modal = document.getElementById('rastrum-crop-modal');
    if (!modal) {
      resolve({ kind: 'skip', file });
      return;
    }
    // One at a time: every opener listens for the same result event, so a
    // second open while the first is loading or showing would be answered
    // with the first photo's crop. It keeps its photo instead. An open that
    // is neither (nothing answered it) is stale: it keeps its photo and this
    // one goes ahead, so a lost answer cannot block every later edit.
    if (settlePending) {
      if (!modal.classList.contains('hidden') || modal.dataset.loading === '1') {
        resolve({ kind: 'skip', file });
        return;
      }
      settlePending({ kind: 'skip', file });
    }

    let settled = false;
    const finish = (r: CropResult) => {
      if (settled) return;
      settled = true;
      if (settlePending === mine) settlePending = null;
      window.removeEventListener('rastrum:cropmodal-result', handler);
      resolve(r);
    };
    const mine = (r: CropResult) => finish(r.kind === 'skip' ? { kind: 'skip', file } : r);
    settlePending = mine;
    const handler = (ev: Event) => {
      const e = ev as CustomEvent<{ kind: 'use' | 'skip' | 'cancel'; file?: File }>;
      const detail = e.detail;
      if (!detail) return;
      // Multiple events may fire on skip (one without file, one with);
      // ignore subsequent ones once we've settled.
      if (detail.kind === 'use' && detail.file) {
        finish({ kind: 'use', file: detail.file });
      } else if (detail.kind === 'skip') {
        finish({ kind: 'skip', file: detail.file ?? file });
      } else {
        finish({ kind: 'cancel' });
      }
    };
    window.addEventListener('rastrum:cropmodal-result', handler);
    window.dispatchEvent(new CustomEvent('rastrum:cropmodal-open', { detail: { file } }));
  });
}

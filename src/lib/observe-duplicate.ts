/**
 * Observe's repeat-photo check (ported from the classic form). For a
 * signed-in person adding a single photo, it compares that photo with the
 * photos of their own observations from the last 7 days still on this
 * device, and shows one line when one is a near-repeat. It never blocks
 * anything: it waits for idle time, compares at most MAX_COMPARED photos,
 * and any failure says nothing.
 */
import { getDB } from './db';
import { resolveObserverRef } from './observe';
import { hammingDistance, hashFile } from './perceptual-hash';
import { clearPipelineState, discardPipelineState } from './pipeline-engine';
import { openConfirmDialog } from './confirm-dialog';

export const WINDOW_DAYS = 7;
export const MAX_COMPARED = 30;
/** dHash bits that may differ between near-identical photos (out of 64). */
export const NEAR_REPEAT_BITS = 5;

export interface StoredPhoto { id: string; createdAt: string; load: () => Promise<File> }

/**
 * The newest stored photo whose hash is within NEAR_REPEAT_BITS of `hash`,
 * comparing at most `max` photos, newest first. A photo whose hash can't
 * be read is skipped. `pause` runs before each comparison (idle time).
 */
export async function findNearRepeat(
  hash: string,
  stored: StoredPhoto[],
  hashOf: (p: StoredPhoto) => Promise<string>,
  opts: { max?: number; pause?: () => Promise<void> } = {},
): Promise<StoredPhoto | null> {
  const newest = [...stored].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, opts.max ?? MAX_COMPARED);
  for (const p of newest) {
    await opts.pause?.();
    let h: string;
    try { h = await hashOf(p); } catch { continue; }
    if (hammingDistance(hash, h) < NEAR_REPEAT_BITS) return p;
  }
  return null;
}

const idle = () => new Promise<void>((r) => {
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(() => r(), { timeout: 1000 }); else setTimeout(r, 50);
});

const hashes = new Map<string, string>();
let run = 0;

export function hideDuplicate(): void {
  run++;
  document.getElementById('obs2-dup')?.classList.add('hidden');
}

export async function checkDuplicatePhoto(files?: ReadonlyArray<{ kind: string; file: File }>): Promise<void> {
  hideDuplicate();
  watchTypedName();
  const mine = run;
  const el = document.getElementById('obs2-dup');
  if (!el || files?.length !== 1 || files[0].kind !== 'photo') return;
  try {
    const ref = await resolveObserverRef(2_000);
    if (ref.kind !== 'user') return;
    await idle();
    const hash = await hashFile(files[0].file);
    const db = getDB();
    const cutoff = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();
    const recent = await db.observations.where('created_at').aboveOrEqual(cutoff).toArray();
    const own = recent.filter((r) => r.observer_kind === 'user'
      && (r.data?.observerRef as { id?: string } | undefined)?.id === ref.id);
    const stored: StoredPhoto[] = [];
    for (const r of own) {
      const blobs = await db.mediaBlobs.where('observation_id').equals(r.id).toArray();
      for (const b of blobs) {
        if (!b.mime_type.startsWith('image/')) continue;
        stored.push({ id: b.id, createdAt: r.created_at, load: async () => new File([b.blob], b.id, { type: b.mime_type }) });
      }
    }
    const hit = await findNearRepeat(hash, stored, async (p) => {
      const known = hashes.get(p.id);
      if (known) return known;
      const h = await hashFile(await p.load());
      hashes.set(p.id, h);
      return h;
    }, { pause: idle });
    if (!hit || mine !== run) return;
    const lang = document.documentElement.lang === 'es' ? 'es' : 'en';
    const date = new Date(hit.createdAt).toLocaleDateString(lang);
    const text = el.querySelector<HTMLElement>('[data-dup-text]');
    if (text) text.textContent = (el.dataset.similar ?? '').replace('{date}', date);
    el.querySelector<HTMLButtonElement>('[data-dup-keep]')!.onclick = hideDuplicate;
    el.querySelector<HTMLButtonElement>('[data-dup-remove]')!.onclick = () => void removeAndStartOver(el);
    el.classList.remove('hidden');
  } catch { /* the check is best-effort */ }
}

// The identification card fills the name field itself, so a value there
// is not something the person typed; only their own input events count.
let typedName = false;
function watchTypedName(): void {
  const input = document.getElementById('obs2-taxon-input');
  if (input && !input.dataset.dupWatch) {
    input.dataset.dupWatch = '1';
    input.addEventListener('input', () => { typedName = true; });
  }
}

/** Has the person typed anything that starting over would clear? */
function hasTypedInput(): boolean {
  const notes = (document.getElementById('obs2-notes') as HTMLTextAreaElement | null)?.value ?? '';
  return typedName || notes.trim() !== '';
}

/**
 * The observation has only this photo, so removing it means starting
 * over: no pipeline is kept (one still running can't save it back) and
 * the page reloads empty. Asks first when something typed would be lost.
 */
async function removeAndStartOver(el: HTMLElement): Promise<void> {
  if (hasTypedInput()) {
    const ok = await openConfirmDialog({
      title: el.dataset.confirmTitle ?? '',
      message: el.dataset.confirmMessage ?? '',
      confirmLabel: el.dataset.confirmYes ?? '',
      cancelLabel: el.dataset.confirmNo ?? '',
    });
    if (!ok) return;
  }
  discardPipelineState();
  await clearPipelineState('__latest__');
  window.location.reload();
}

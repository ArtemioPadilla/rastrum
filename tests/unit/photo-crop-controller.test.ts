/**
 * The crop modal takes one photo at a time: every opener listens for the
 * same result event, so a second open while one is pending would get the
 * first photo's crop.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { openCropModal } from '../../src/lib/photo-crop-controller';

const result = (detail: unknown) => window.dispatchEvent(new CustomEvent('rastrum:cropmodal-result', { detail }));

let modalListener: ((e: Event) => void) | null = null;
beforeEach(() => {
  document.body.innerHTML = '<div id="rastrum-crop-modal" class="hidden"></div>';
  if (modalListener) window.removeEventListener('rastrum:cropmodal-open', modalListener);
  modalListener = null;
});

/** Stands in for PhotoCropModal.astro: an open marks the modal as loading. */
function modalAnswersOpens() {
  modalListener = () => { document.getElementById('rastrum-crop-modal')!.dataset.loading = '1'; };
  window.addEventListener('rastrum:cropmodal-open', modalListener);
}
const opened = () => {
  const m = document.getElementById('rastrum-crop-modal')!;
  delete m.dataset.loading;
  m.classList.remove('hidden');
};
const closed = () => document.getElementById('rastrum-crop-modal')!.classList.add('hidden');

describe('openCropModal', () => {
  it('a second open while one is pending keeps its photo; the first gets its own result', async () => {
    const a = new File(['a'], 'a.jpg', { type: 'image/jpeg' });
    const b = new File(['b'], 'b.jpg', { type: 'image/jpeg' });
    const cropped = new File(['A'], 'a.jpg', { type: 'image/jpeg' });
    modalAnswersOpens();
    const opens: File[] = [];
    window.addEventListener('rastrum:cropmodal-open', (e) => opens.push((e as CustomEvent<{ file: File }>).detail.file));

    const first = openCropModal(a);
    // While the modal's code loads…
    await expect(openCropModal(b)).resolves.toEqual({ kind: 'skip', file: b });
    // …and while it shows.
    opened();
    await expect(openCropModal(b)).resolves.toEqual({ kind: 'skip', file: b });
    expect(opens).toEqual([a]);
    result({ kind: 'use', file: cropped });
    closed();
    await expect(first).resolves.toEqual({ kind: 'use', file: cropped });

    // Free again once answered.
    const third = openCropModal(b);
    result({ kind: 'cancel' });
    await expect(third).resolves.toEqual({ kind: 'cancel' });
  });

  it('an open nothing answered (the modal\'s script never ran) does not block every later edit', async () => {
    const a = new File(['a'], 'a.jpg');
    const b = new File(['b'], 'b.jpg');
    const first = openCropModal(a);
    const second = openCropModal(b);
    await expect(first).resolves.toEqual({ kind: 'skip', file: a });
    result({ kind: 'cancel' });
    await expect(second).resolves.toEqual({ kind: 'cancel' });
  });

  it('with no modal on the page, the photo is kept', async () => {
    document.body.innerHTML = '';
    const f = new File(['x'], 'x.jpg');
    await expect(openCropModal(f)).resolves.toEqual({ kind: 'skip', file: f });
  });
});

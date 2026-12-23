/**
 * The crop modal takes one photo at a time: every opener listens for the
 * same result event, so a second open while one is pending would get the
 * first photo's crop.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { openCropModal } from '../../src/lib/photo-crop-controller';

const result = (detail: unknown) => window.dispatchEvent(new CustomEvent('rastrum:cropmodal-result', { detail }));

beforeEach(() => { document.body.innerHTML = '<div id="rastrum-crop-modal" class="hidden"></div>'; });

describe('openCropModal', () => {
  it('a second open while one is pending keeps its photo; the first gets its own result', async () => {
    const a = new File(['a'], 'a.jpg', { type: 'image/jpeg' });
    const b = new File(['b'], 'b.jpg', { type: 'image/jpeg' });
    const cropped = new File(['A'], 'a.jpg', { type: 'image/jpeg' });
    const opens: File[] = [];
    window.addEventListener('rastrum:cropmodal-open', (e) => opens.push((e as CustomEvent<{ file: File }>).detail.file));

    const first = openCropModal(a);
    await expect(openCropModal(b)).resolves.toEqual({ kind: 'skip', file: b });
    expect(opens).toEqual([a]);
    result({ kind: 'use', file: cropped });
    await expect(first).resolves.toEqual({ kind: 'use', file: cropped });

    // Free again once answered.
    const third = openCropModal(b);
    result({ kind: 'cancel' });
    await expect(third).resolves.toEqual({ kind: 'cancel' });
  });

  it('with no modal on the page, the photo is kept', async () => {
    document.body.innerHTML = '';
    const f = new File(['x'], 'x.jpg');
    await expect(openCropModal(f)).resolves.toEqual({ kind: 'skip', file: f });
  });
});

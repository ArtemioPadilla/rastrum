import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const bytes = (name: string) => {
  const b = readFileSync(join(__dirname, '../e2e/fixtures/photos', name));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

afterEach(() => { vi.doUnmock('exifr'); vi.resetModules(); });

describe('readPhotoMeta', () => {
  it("reads a photo's date and place", async () => {
    const { readPhotoMeta } = await import('../../src/lib/photo-meta-read');
    const m = await readPhotoMeta(bytes('old-gps.jpg'), Date.parse('2026-12-22T00:00:00Z'));
    expect(m.takenAt).toBe('2026-12-03T13:15:00.000Z');
    expect(m.place?.lat).toBeCloseTo(19.4333, 3);
  });

  it('a file that opens with nothing in it is "no date or place"', async () => {
    const { readPhotoMeta } = await import('../../src/lib/photo-meta-read');
    expect(await readPhotoMeta(new TextEncoder().encode('not a photo').buffer)).toEqual({ takenAt: null, place: null });
  });

  it('a reader that cannot load is not "no date or place": it rejects, so the caller waits', async () => {
    vi.resetModules();
    vi.doMock('exifr', () => { throw new Error('chunk failed'); });
    const { readPhotoMeta } = await import('../../src/lib/photo-meta-read');
    await expect(readPhotoMeta(bytes('old-gps.jpg'))).rejects.toThrow();
    const { readFilesMeta } = await import('../../src/lib/observe-when-where');
    await expect(readFilesMeta([{ kind: 'photo', file: new Blob([bytes('old-gps.jpg')]) }])).rejects.toThrow();
  });
});

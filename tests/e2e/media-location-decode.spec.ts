/**
 * A photo cleared of its location still decodes to the same pixels in a
 * browser (the unit test checks the image data bytes; this checks a real
 * decoder). Chromium has no HEIC or MPEG-4 Part 2 decoder: those formats are
 * covered by the unit test's byte comparison.
 */
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { withoutLocation } from '../../src/lib/media-location';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/media-location/${name}`, import.meta.url));
const CASES: Array<[string, string]> = [
  ['gps-xmp.jpg', 'image/jpeg'],
  ['gps.png', 'image/png'],
  ['gps-im-text.png', 'image/png'],
  ['gps.webp', 'image/webp'],
  ['gps.avif', 'image/avif'],
];

/** Decodes in the page and returns the size and a digest of the pixels. */
async function decoded(page: import('@playwright/test').Page, bytes: Uint8Array, type: string) {
  const src = `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
  return page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0x811c9dc5;
    for (const p of pixels) hash = Math.imul(hash ^ p, 0x01000193) >>> 0;
    return { w: img.naturalWidth, h: img.naturalHeight, pixels: hash };
  }, src);
}

for (const [name, type] of CASES) {
  test(`${name} decodes after its location is cleared`, async ({ page }) => {
    await page.setContent('<!doctype html><title>decode</title>');
    const before = new Uint8Array(fixture(name));
    const after = new Uint8Array(await (await withoutLocation(new Blob([before], { type }))).arrayBuffer());
    expect(after).not.toEqual(before);
    const was = await decoded(page, before, type);
    expect(was.w * was.h).toBe(64 * 48);
    expect(await decoded(page, after, type)).toEqual(was);
  });
}

import { describe, expect, it } from 'vitest';
import { body, title } from '../src/font-atlas';
import { Canvas, crc32, fitText, measure, PNG_SIGNATURE, wrapText } from '../src/png';
import { inflate, readChunks } from './helpers';

describe('PNG encoder', () => {
  it('writes a valid indexed PNG whose pixels round-trip', async () => {
    const c = new Canvas(40, 20, 0x000000);
    c.fillRect(0, 0, 40, 5, 0xff0000);
    c.drawText(body, 'Ab', 2, 18, 0xffffff);
    const png = await c.toPng();

    expect(Array.from(png.subarray(0, 8))).toEqual(Array.from(PNG_SIGNATURE));
    const chunks = readChunks(png);
    expect(chunks.map((ch) => ch.type)).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND']);
    for (const ch of chunks) {
      const typed = new Uint8Array(4 + ch.data.length);
      typed.set(new TextEncoder().encode(ch.type));
      typed.set(ch.data, 4);
      expect(crc32(typed)).toBe(ch.crc);
    }
    const ihdr = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset);
    expect(ihdr.getUint32(0)).toBe(40);
    expect(ihdr.getUint32(4)).toBe(20);
    expect(chunks[0].data[8]).toBe(8);
    expect(chunks[0].data[9]).toBe(3);
    expect(chunks[1].data.length).toBe(c.paletteSize * 3);

    const raw = await inflate(chunks[2].data);
    expect(raw.length).toBe(20 * 41);
    for (let y = 0; y < 20; y++) {
      expect(raw[y * 41]).toBe(0);
      expect(Array.from(raw.subarray(y * 41 + 1, (y + 1) * 41))).toEqual(
        Array.from(c.pixels.subarray(y * 40, (y + 1) * 40)),
      );
    }
    // The red band is palette entry 1 and covers the first five rows.
    expect(c.pixels[0]).toBe(1);
    expect(c.pixels[5 * 40]).not.toBe(1);
    // Text actually drew something besides background and the band.
    expect(new Set(c.pixels).size).toBeGreaterThan(3);
  });

  it('matches the reference CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('never exceeds 256 palette entries', () => {
    const c = new Canvas(10, 10, 0);
    for (let i = 0; i < 400; i++) c.colour(i * 997);
    expect(c.paletteSize).toBe(256);
  });
});

describe('text layout', () => {
  it('fits with an ellipsis only when needed', () => {
    expect(fitText(body, 'short', 500)).toBe('short');
    const cut = fitText(body, 'a very long line of text that cannot fit', 120);
    expect(cut.endsWith('…')).toBe(true);
    expect(measure(body, cut)).toBeLessThanOrEqual(120);
  });

  it('wraps into at most the requested lines, each within width', () => {
    const lines = wrapText(title, 'Ambystoma mexicanum subsp. altamirani var. longissima extra words', 600, 2);
    expect(lines.length).toBeLessThanOrEqual(2);
    for (const l of lines) expect(measure(title, l)).toBeLessThanOrEqual(600);
  });

  it('falls back for characters outside the atlas', () => {
    // 'ř' is not in the atlas: NFD strips it to 'r'.
    expect(measure(body, 'ř')).toBe(measure(body, 'r'));
    expect(measure(body, '漢')).toBe(measure(body, '?'));
  });
});

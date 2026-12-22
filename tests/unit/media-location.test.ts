/**
 * Files leave the device without the camera's location. The fixtures are
 * 64x48 noise and test bars made with Pillow and ffmpeg, all tagged with
 * the same made-up point (19.4326, -99.1332).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import exifr from 'exifr';
import { clearPhotoLocation, withoutLocation } from '../../src/lib/media-location';

const ROOT = join(__dirname, '../..');
const file = (name: string) => new Uint8Array(readFileSync(join(ROOT, 'tests/fixtures/media-location', name)));
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('photos', () => {
  // exifr reads HEIC and AVIF the same way; Pillow only writes AVIF here.
  it.each(['gps-xmp.jpg', 'gps.avif', 'gps.png'])('%s: GPS goes, date and orientation stay', async (name) => {
    const bytes = file(name);
    expect((await exifr.gps(Buffer.from(bytes)))?.latitude).toBeCloseTo(19.4326, 3);
    const size = bytes.length;
    expect(clearPhotoLocation(bytes)).toBe(true);
    expect(bytes.length).toBe(size);
    const left = await exifr.parse(Buffer.from(bytes), { gps: true, tiff: true, exif: true, xmp: true, translateValues: false });
    expect(left.latitude).toBeUndefined();
    expect(Object.keys(left).filter((k) => /gps/i.test(k) && String(left[k]).trim() !== '' && k !== 'GPSInfoIFDPointer' && k !== 'GPSInfo')).toEqual([]);
    // AVIF keeps orientation in the container, not in EXIF.
    if (name !== 'gps.avif') expect(left.Orientation).toBe(6);
    expect(left.Make).toBe('TestCam');
    expect(left.DateTimeOriginal).toBeInstanceOf(Date);
    expect(clearPhotoLocation(bytes)).toBe(false);
  });

  it('clears XMP attributes and elements', () => {
    const bytes = file('gps-xmp.jpg');
    expect(text(bytes)).toMatch(/19,25\.956N[\s\S]*99,7\.992W[\s\S]*>19\.4326</);
    clearPhotoLocation(bytes);
    expect(text(bytes)).not.toMatch(/19,25|99,7|19\.4326/);
    expect(text(bytes)).toContain('drone-dji:RelativeAltitude="+5"');
  });

  it('clears the EXIF chunk of a WebP', () => {
    const bytes = file('gps.webp');
    const degrees = Buffer.from([19, 0, 0, 0, 1, 0, 0, 0, 25, 0, 0, 0, 1, 0, 0, 0]);
    const big = Buffer.from([0, 0, 0, 19, 0, 0, 0, 1, 0, 0, 0, 25, 0, 0, 0, 1]);
    const has = () => Buffer.from(bytes).includes(degrees) || Buffer.from(bytes).includes(big);
    expect(has()).toBe(true);
    expect(clearPhotoLocation(bytes)).toBe(true);
    expect(has()).toBe(false);
  });

  it('leaves a photo without location byte for byte', () => {
    const bytes = file('plain.jpg');
    expect(clearPhotoLocation(bytes)).toBe(false);
    expect(bytes).toEqual(file('plain.jpg'));
  });

  it('survives truncated and random bytes', () => {
    const full = file('gps-xmp.jpg');
    for (let n = 0; n < full.length; n += 7) expect(() => clearPhotoLocation(full.slice(0, n))).not.toThrow();
    let seed = 1;
    const noise = Uint8Array.from({ length: 200_000 }, () => (seed = (seed * 48271) % 2147483647) & 0xff);
    for (let i = 0; i < noise.length - 8; i += 512) noise.set(i % 1024 ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a], i);
    expect(() => clearPhotoLocation(noise)).not.toThrow();
  });
});

describe('withoutLocation', () => {
  it('clears QuickTime location text and keeps the recording', async () => {
    const before = file('gps.mov');
    expect(text(before)).toContain('+19.4326-099.1332');
    const out = await withoutLocation(new Blob([before], { type: 'video/quicktime' }));
    const after = await bytesOf(out);
    expect(out.type).toBe('video/quicktime');
    expect(after.length).toBe(before.length);
    expect(text(after)).not.toContain('19.4326');
    expect(text(after)).toContain('+00.0000-000.0000');
    const mdat = text(before).indexOf('mdat');
    const moov = text(before).indexOf('moov');
    expect(after.slice(mdat, moov)).toEqual(before.slice(mdat, moov));
  });

  it('clears the 3GPP loci box of an MP4', async () => {
    const before = file('gps.mp4');
    const at = text(before).indexOf('loci');
    const size = new DataView(before.buffer, before.byteOffset + at - 4).getUint32(0);
    expect(before.slice(at + 8, at - 4 + size).some((b) => b !== 0)).toBe(true);
    const after = await bytesOf(await withoutLocation(new Blob([before], { type: 'video/mp4' })));
    expect(after.length).toBe(before.length);
    expect(after.slice(at + 8, at - 4 + size).every((b) => b === 0)).toBe(true);
  });

  it('knows a photo by its bytes when the type is missing', async () => {
    const out = await withoutLocation(new Blob([file('gps.avif')]));
    expect(await exifr.gps(Buffer.from(await bytesOf(out)))).toBeUndefined();
  });

  it('returns the same blob when there is nothing to clear', async () => {
    for (const blob of [new Blob([file('plain.jpg')], { type: 'image/jpeg' }), new Blob(['abc'], { type: 'audio/webm' }), new Blob([])]) {
      expect(await withoutLocation(blob)).toBe(blob);
    }
  });
});

describe('where it is used', () => {
  const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
  it('the CLI copy is identical', () => {
    expect(read('cli/src/media-location.ts')).toBe(read('src/lib/media-location.ts'));
  });
  it('the CLI clears the bytes before the PUT', () => {
    expect(read('cli/src/cli.ts')).toMatch(/bytes = new Uint8Array\(await readFile\(entry\.path\)\);[^=]*?clearPhotoLocation\(bytes\);[\s\S]*?putBytes\(url, bytes, contentType\)/);
  });
  it('sync clears every original it uploads', () => {
    expect(read('src/lib/sync.ts')).toMatch(/if \(payload === b\.blob\) payload = await withoutLocation\(b\.blob\);[\s\S]*?uploadMedia\(payload,/);
  });
});

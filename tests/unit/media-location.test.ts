/**
 * Files leave the device without the camera's location. The fixtures are
 * 64x48 noise and test bars made with Pillow, pillow-heif (make-heic.py),
 * ImageMagick and ffmpeg, all tagged with the same made-up point
 * (19.4326, -99.1332). exifr is the independent reader; "still decodes" is
 * checked here as "the image or recording data is byte for byte the same"
 * and in tests/e2e/media-location-decode.spec.ts by a browser.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import exifr from 'exifr';
import {
  LocationNotClearedError, clearPhotoLocation, photoLocationLeft, withoutLocation,
} from '../../src/lib/media-location';

const ROOT = join(__dirname, '../..');
const file = (name: string) => new Uint8Array(readFileSync(join(ROOT, 'tests/fixtures/media-location', name)));
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('photos', () => {
  it.each(['gps-xmp.jpg', 'gps.heic', 'gps.avif', 'gps.png', 'gps-im-text.png'])('%s: GPS goes, date and orientation stay', async (name) => {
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
    expect(await photoLocationLeft(bytes)).toBe(false);
    expect(text(bytes)).not.toMatch(/19[.,]4326|19\/1,25\/1|99\/1,7\/1/);
    expect(clearPhotoLocation(bytes)).toBe(false);
  });

  it('image data is untouched, so the picture decodes as before', () => {
    for (const name of ['gps-xmp.jpg', 'gps.heic', 'gps.avif', 'gps.png', 'gps-im-text.png', 'gps.webp']) {
      const before = file(name);
      const after = file(name);
      clearPhotoLocation(after);
      expect(imageData(name, after), name).toEqual(imageData(name, before));
      expect(imageData(name, before).length, name).toBeGreaterThan(500);
    }
  });

  it('PNG chunks it edits keep a valid checksum', () => {
    const bytes = file('gps-im-text.png');
    clearPhotoLocation(bytes);
    for (const c of pngChunks(bytes)) expect(c.crcOk, c.kind).toBe(true);
    expect(text(bytes)).toMatch(/exif:GPSLatitude\0 +\0*/);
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

describe('a position it cannot clear is refused', () => {
  const refused = async (bytes: Uint8Array<ArrayBuffer>, type: string) => {
    expect(type.startsWith('video/') || await photoLocationLeft(bytes)).toBe(true);
    await expect(withoutLocation(new Blob([bytes], { type }))).rejects.toBeInstanceOf(LocationNotClearedError);
  };

  it('a compressed ImageMagick raw profile that holds a position', async () => {
    await refused(file('gps-im-raw.png'), 'image/png');
  });

  it('a compressed raw profile without a position is not refused', async () => {
    const bytes = file('im-nogps.png');
    expect(pngChunks(bytes).some((c) => c.kind === 'zTXt')).toBe(true);
    expect(await photoLocationLeft(bytes)).toBe(false);
    const blob = new Blob([bytes], { type: 'image/png' });
    expect(await withoutLocation(blob)).toBe(blob);
  });

  it('an uncompressed raw profile is cleared in place', async () => {
    // gps-im-raw.png's XMP profile, written as plain tEXt.
    const raw = pngChunks(file('gps-im-raw.png')).find((c) => c.kind === 'zTXt')!;
    const z = Buffer.from(file('gps-im-raw.png')).subarray(raw.at + 8, raw.at + 8 + raw.length);
    const keyword = z.subarray(0, z.indexOf(0));
    const hexText = inflateSync(z.subarray(z.indexOf(0) + 2));
    const bytes = withChunk(file('im-nogps.png').slice(), 'tEXt', Buffer.concat([keyword, Buffer.from([0]), hexText]));
    const decoded = () => {
      const c = pngChunks(bytes).find((x) => x.kind === 'tEXt' && Buffer.from(bytes).toString('latin1', x.at + 8, x.at + 8 + keyword.length) === keyword.toString('latin1'))!;
      const body = Buffer.from(bytes).toString('latin1', c.at + 8 + keyword.length + 1, c.at + 8 + c.length);
      const [, , len, ...hex] = body.split('\n');
      return Buffer.from(hex.join('').replace(/\s/g, ''), 'hex').subarray(0, Number(len)).toString('latin1');
    };
    expect(decoded()).toMatch(/19,25\.956N/);
    const size = bytes.length;
    expect(clearPhotoLocation(bytes)).toBe(true);
    expect(bytes.length).toBe(size);
    expect(decoded()).not.toMatch(/19,25|99,7|19\.4326/);
    expect(decoded()).toContain('xmpmeta');
    expect(await photoLocationLeft(bytes)).toBe(false);
    for (const c of pngChunks(bytes)) expect(c.crcOk, c.kind).toBe(true);
  });

  it('a GPS block it cannot read', async () => {
    for (const name of ['gps-xmp.jpg', 'gps.heic']) {
      const bytes = file(name);
      const gps = gpsIfd(bytes);
      // The first field's type becomes one TIFF does not have.
      bytes[gps.at + 2 + 2 + (gps.little ? 0 : 1)] = 0x77;
      await refused(bytes, 'image/jpeg');
    }
  });

  it('a position nested in XMP', async () => {
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><exif:GPSLatitude><rdf:Alt><rdf:li>19,25.956N</rdf:li></rdf:Alt></exif:GPSLatitude></x:xmpmeta>';
    await refused(new Uint8Array([...file('plain.jpg'), ...Buffer.from(xmp, 'latin1')]), 'image/jpeg');
    const harmless = '<exif:GPSVersionID><rdf:Seq><rdf:li>2</rdf:li></rdf:Seq></exif:GPSVersionID>';
    expect(await photoLocationLeft(new Uint8Array([...file('plain.jpg'), ...Buffer.from(harmless, 'latin1')]))).toBe(false);
  });

  it('a movie position written in a form it does not read', async () => {
    for (const name of ['gps.mov', 'gps-xyz.mov']) {
      const bytes = file(name);
      const at = text(bytes).indexOf('+19.4326-099.1332');
      bytes[text(bytes).indexOf('/', at)] = 0x20;
      await refused(bytes, 'video/quicktime');
    }
  });
});

describe('withoutLocation', () => {
  it('clears the QuickTime ©xyz atom', async () => {
    const before = file('gps-xyz.mov');
    const after = await bytesOf(await withoutLocation(new Blob([before], { type: 'video/quicktime' })));
    expect(after.length).toBe(before.length);
    expect(text(after)).not.toContain('19.4326');
    expect(imageData('gps-xyz.mov', after)).toEqual(imageData('gps-xyz.mov', before));
  });

  it('walks a large movie box instead of reading it whole, and refuses an unknown large one', async () => {
    const box = (kind: string, ...parts: Uint8Array[]) => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(8 + body.length);
      head.write(kind, 4, 'latin1');
      return Buffer.concat([head, body]);
    };
    const xyz = box('\xa9xyz', Buffer.from([0, 18, 0x55, 0xc4]), Buffer.from('+19.4326-099.1332/', 'latin1'));
    const big = new Uint8Array(65 * 1024 * 1024);
    const movie = (leaf: string) => new Blob([
      box('ftyp', Buffer.from('qt  \0\0\0\0qt  ', 'latin1')),
      box('moov', box('udta', xyz), box('trak', box('mdia', box('minf', box('stbl', box(leaf, big)))))),
      box('mdat', Buffer.alloc(64)),
    ], { type: 'video/quicktime' });
    const out = await withoutLocation(movie('stco'));
    expect(out.size).toBe(movie('stco').size);
    const head = Buffer.from(await out.slice(0, 200).arrayBuffer()).toString('latin1');
    expect(head).toContain('+00.0000-000.0000/');
    await expect(withoutLocation(movie('uuid'))).rejects.toBeInstanceOf(LocationNotClearedError);
  });

  it('reads a QuickTime file that does not start with ftyp', async () => {
    const before = file('gps.mov');
    const moov = text(before).indexOf('moov') - 4;
    const mdat = text(before).indexOf('mdat') - 4;
    const reordered = new Uint8Array([...before.slice(moov), ...before.slice(mdat, moov)]);
    const out = await bytesOf(await withoutLocation(new Blob([reordered], { type: 'video/quicktime' })));
    expect(text(out)).not.toContain('19.4326');
  });

  it('clears QuickTime location text and keeps the recording', async () => {
    const before = file('gps.mov');
    expect(text(before)).toContain('+19.4326-099.1332');
    const out = await withoutLocation(new Blob([before], { type: 'video/quicktime' }));
    const after = await bytesOf(out);
    expect(out.type).toBe('video/quicktime');
    expect(after.length).toBe(before.length);
    expect(text(after)).not.toContain('19.4326');
    expect(text(after)).toContain('+00.0000-000.0000');
    expect(imageData('gps.mov', after)).toEqual(imageData('gps.mov', before));
  });

  it('clears the 3GPP loci box of an MP4', async () => {
    const before = file('gps.mp4');
    const at = text(before).indexOf('loci');
    const size = new DataView(before.buffer, before.byteOffset + at - 4).getUint32(0);
    expect(before.slice(at + 8, at - 4 + size).some((b) => b !== 0)).toBe(true);
    const after = await bytesOf(await withoutLocation(new Blob([before], { type: 'video/mp4' })));
    expect(after.length).toBe(before.length);
    expect(after.slice(at + 8, at - 4 + size).every((b) => b === 0)).toBe(true);
    expect(imageData('gps.mp4', after)).toEqual(imageData('gps.mp4', before));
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
  it('the CLI refuses a file whose position is left', () => {
    expect(read('cli/src/cli.ts')).toMatch(/clearPhotoLocation\(bytes\);[\s\S]*?if \(await photoLocationLeft\(bytes\)\) \{[\s\S]*?return;[\s\S]*?putBytes\(url, bytes, contentType\)/);
  });
  it('sync clears every original it uploads, and refuses one it cannot clear', () => {
    expect(read('src/lib/sync.ts')).toMatch(/if \(payload === b\.blob\) \{\s*payload = await withoutLocation\(b\.blob\)\.catch[\s\S]*?new UploadRejectedError\('location'\)[\s\S]*?uploadMedia\(payload,/);
  });
});

// ── Independent structure readers for the tests (not the code under test) ──

function pngChunks(bytes: Uint8Array): Array<{ kind: string; at: number; length: number; crcOk: boolean }> {
  const b = Buffer.from(bytes);
  const out = [];
  for (let at = 8; at + 12 <= b.length;) {
    const length = b.readUInt32BE(at);
    const kind = b.toString('latin1', at + 4, at + 8);
    out.push({ kind, at, length, crcOk: crc32(b.subarray(at + 4, at + 8 + length)) === b.readUInt32BE(at + 8 + length) });
    at += 12 + length;
  }
  return out;
}

function boxes(bytes: Uint8Array): Array<{ kind: string; at: number; size: number }> {
  const b = Buffer.from(bytes);
  const out = [];
  for (let at = 0; at + 8 <= b.length;) {
    const size = b.readUInt32BE(at) || b.length - at;
    out.push({ kind: b.toString('latin1', at + 4, at + 8), at, size });
    if (size < 8) break;
    at += size;
  }
  return out;
}

/** The bytes a decoder turns into pixels or frames. */
function imageData(name: string, bytes: Uint8Array): Uint8Array {
  const b = Buffer.from(bytes);
  if (name.endsWith('.jpg')) return bytes.slice(b.indexOf(Buffer.from([0xff, 0xda])));
  if (name.endsWith('.png')) {
    return Buffer.concat(pngChunks(bytes).filter((c) => c.kind === 'IDAT').map((c) => b.subarray(c.at, c.at + 12 + c.length)));
  }
  if (name.endsWith('.webp')) {
    const at = Math.max(b.indexOf('VP8 '), b.indexOf('VP8L'));
    return bytes.slice(at, at + 8 + b.readUInt32LE(at + 4));
  }
  if (name.endsWith('.heic') || name.endsWith('.avif')) {
    return Buffer.concat(heifItems(bytes).filter((x) => x.type === 'hvc1' || x.type === 'av01')
      .map((x) => b.subarray(x.offset, x.offset + x.length)));
  }
  const mdat = boxes(bytes).find((x) => x.kind === 'mdat');
  if (!mdat) throw new Error(`${name}: no mdat`);
  return bytes.slice(mdat.at, mdat.at + mdat.size);
}

/** The GPS IFD of the first TIFF header, found by walking IFD0 independently. */
function gpsIfd(bytes: Uint8Array): { at: number; little: boolean } {
  const b = Buffer.from(bytes);
  let start = -1;
  for (const sig of [Buffer.from('MM\0*', 'latin1'), Buffer.from('II*\0', 'latin1')]) {
    const i = b.indexOf(sig);
    if (i >= 0 && (start < 0 || i < start)) start = i;
  }
  const little = b[start] === 0x49;
  const u16 = (o: number) => (little ? b.readUInt16LE(start + o) : b.readUInt16BE(start + o));
  const u32 = (o: number) => (little ? b.readUInt32LE(start + o) : b.readUInt32BE(start + o));
  const ifd0 = u32(4);
  for (let i = 0; i < u16(ifd0); i++) {
    const e = ifd0 + 2 + i * 12;
    if (u16(e) === 0x8825) return { at: start + u32(e + 8), little };
  }
  throw new Error('no GPS IFD');
}

/** HEIF items: type from iinf, first extent from iloc (versions 0-2, base offset added). */
function heifItems(bytes: Uint8Array): Array<{ id: number; type: string; offset: number; length: number }> {
  const b = Buffer.from(bytes);
  const meta = boxes(bytes).find((x) => x.kind === 'meta');
  if (!meta) throw new Error('no meta');
  const inner = boxes(bytes.subarray(meta.at + 12, meta.at + meta.size)).map((x) => ({ ...x, at: x.at + meta.at + 12 }));
  const uint = (at: number, n: number) => (n === 0 ? 0 : n === 2 ? b.readUInt16BE(at) : n === 4 ? b.readUInt32BE(at) : Number(b.readBigUInt64BE(at)));
  const types = new Map<number, string>();
  const iinf = inner.find((x) => x.kind === 'iinf')!;
  const iinfV = b[iinf.at + 8];
  let at = iinf.at + 12 + (iinfV === 0 ? 2 : 4);
  while (at < iinf.at + iinf.size) {
    const size = b.readUInt32BE(at);
    const v = b[at + 8];
    const idLen = v === 3 ? 4 : 2;
    types.set(uint(at + 12, idLen), b.toString('latin1', at + 12 + idLen + 2, at + 12 + idLen + 6));
    at += size;
  }
  const iloc = inner.find((x) => x.kind === 'iloc')!;
  const v = b[iloc.at + 8];
  let p = iloc.at + 12;
  const offSize = b[p] >> 4, lenSize = b[p] & 15, baseSize = b[p + 1] >> 4, idxSize = v ? b[p + 1] & 15 : 0;
  p += 2;
  const idLen = v === 2 ? 4 : 2;
  const count = uint(p, idLen); p += idLen;
  const out = [];
  for (let i = 0; i < count; i++) {
    const id = uint(p, idLen); p += idLen;
    if (v) p += 2;
    p += 2;
    const base = uint(p, baseSize); p += baseSize;
    const extents = b.readUInt16BE(p); p += 2;
    for (let e = 0; e < extents; e++) {
      p += idxSize;
      const offset = uint(p, offSize); p += offSize;
      const length = uint(p, lenSize); p += lenSize;
      if (e === 0) out.push({ id, type: types.get(id) ?? '', offset: base + offset, length });
    }
  }
  return out;
}

/** Inserts a chunk before IEND with a correct checksum (for building test PNGs). */
function withChunk(png: Uint8Array, kind: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const b = Buffer.from(png);
  const iend = pngChunks(png).find((c) => c.kind === 'IEND')!;
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length);
  head.write(kind, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
  return new Uint8Array(Buffer.concat([b.subarray(0, iend.at), head, body, crc, b.subarray(iend.at)]));
}

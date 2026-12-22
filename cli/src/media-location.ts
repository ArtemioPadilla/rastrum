/**
 * Removes the place a camera wrote inside a photo or video, so a published
 * file never says more than the observation's own (maybe obscured) point.
 *
 * Edits bytes in place and never changes the length, so it needs no decoder
 * and works for what a browser cannot re-encode (HEIC, video). It clears the
 * EXIF GPS block (in JPEG, HEIC/AVIF, PNG and WebP alike), GPS fields in XMP
 * and in PNG text chunks, and the MP4/MOV location atoms. Dates, camera data
 * and orientation stay. A file that still claims a position it cannot clear
 * (a GPS block it cannot read, compressed PNG text) is refused: see
 * LocationNotClearedError.
 *
 * cli/src/media-location.ts is a copy: the CLI is its own package. A unit
 * test keeps the two identical.
 */

const latin1 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
};

/** The file claims a position this helper cannot remove; do not publish it. */
export class LocationNotClearedError extends Error {
  constructor() {
    super('the file carries location data that cannot be removed');
    this.name = 'LocationNotClearedError';
  }
}

/** Bytes per component, by TIFF field type. */
const TIFF_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const GPS_IFD_TAG = 0x8825;

/**
 * Walks the TIFF structure at `start`. With `clear`, blanks its GPS block;
 * either way returns what it found: `cleared` if a block was blanked, `left`
 * if a GPS block is still there that could not be read.
 */
function tiffGps(bytes: Uint8Array, start: number, clear: boolean): { cleared: boolean; left: boolean } {
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, bytes.length - start);
  const little = bytes[start] === 0x49;
  const u16 = (at: number) => (at + 2 <= view.byteLength ? view.getUint16(at, little) : 0);
  const u32 = (at: number) => (at + 4 <= view.byteLength ? view.getUint32(at, little) : 0);
  const entries = (ifd: number): number[] => {
    const count = u16(ifd);
    if (ifd < 8 || count === 0 || count > 512 || ifd + 2 + count * 12 > view.byteLength) return [];
    const at = Array.from({ length: count }, (_, i) => ifd + 2 + i * 12);
    return at.every((e) => u16(e + 2) >= 1 && u16(e + 2) <= 13) ? at : [];
  };

  let cleared = false;
  let left = false;
  for (let ifd = u32(4), hops = 0; ifd !== 0 && hops < 8; hops++) {
    const list = entries(ifd);
    if (list.length === 0) break;
    for (const entry of list) {
      if (u16(entry) !== GPS_IFD_TAG) continue;
      const gps = u32(entry + 8);
      const fields = entries(gps);
      if (clear) {
        for (const field of fields) {
          const size = u32(field + 4) * TIFF_SIZE[u16(field + 2)];
          const value = u32(field + 8);
          if (size > 4 && value + size <= view.byteLength) bytes.fill(0, start + value, start + value + size);
          bytes.fill(0, start + field, start + field + 12);
        }
        if (fields.length > 0) {
          view.setUint16(gps, 0);
          cleared = true;
        }
      }
      // A block that says it has fields but cannot be read as such.
      if (u16(gps) !== 0) left = true;
    }
    ifd = u32(ifd + 2 + list.length * 12);
  }
  return { cleared, left };
}

function eachTiff(bytes: Uint8Array, visit: (start: number) => void): void {
  for (let i = 0; i + 8 < bytes.length; i++) {
    const little = bytes[i] === 0x49 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x2a && bytes[i + 3] === 0;
    const big = bytes[i] === 0x4d && bytes[i + 1] === 0x4d && bytes[i + 2] === 0 && bytes[i + 3] === 0x2a;
    if (little || big) visit(i);
  }
}

/** Blanks GPS fields in XMP: `exif:GPSLatitude="…"`, `<drone-dji:GpsLatitude>…<`. */
function clearXmpGps(bytes: Uint8Array): boolean {
  let cleared = false;
  for (let i = 1; i < bytes.length - 4; i++) {
    if (bytes[i - 1] !== 0x3a /* : */ || (bytes[i] | 32) !== 0x67 || (bytes[i + 1] | 32) !== 0x70 || (bytes[i + 2] | 32) !== 0x73) continue;
    const text = latin1(bytes.subarray(i, i + 256));
    const m = /^(gps\w*\s*(?:=\s*["']|>))([^"'<]+)["'<]/i.exec(text);
    if (!m || m[2].trim() === '') continue;
    bytes.fill(0x20, i + m[1].length, i + m[1].length + m[2].length);
    cleared = true;
  }
  return cleared;
}

/** The keys that are a position (not its altitude, time or version). */
const POSITION_KEY = '(?:gps(?:dest)?(?:latitude|longitude)|gpsposition|gpscoordinates)';

/** A position left in XMP in a form clearXmpGps does not read (nested values). */
function xmpPositionLeft(text: string): boolean {
  const attr = new RegExp(`:${POSITION_KEY}\\s*=\\s*["']([^"']*)["']`, 'gi');
  for (const m of text.matchAll(attr)) if (/[1-9]/.test(m[1])) return true;
  const element = new RegExp(`<([\\w.-]+):(${POSITION_KEY})\\b[^>]*>([\\s\\S]{0,4096}?)</\\1:\\2>`, 'gi');
  // A digit in the text between tags (not inside a tag's own markup).
  for (const m of text.matchAll(element)) if (/(?:^|>)[^<]*[1-9]/.test(m[3])) return true;
  return false;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (bytes: Uint8Array) => PNG_SIGNATURE.every((b, i) => bytes[i] === b);

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface PngChunk { at: number; length: number; kind: string }
function pngChunks(bytes: Uint8Array): PngChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const out: PngChunk[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    if (at + 12 + length > bytes.length) break;
    out.push({ at, length, kind: latin1(bytes.subarray(at + 4, at + 8)) });
    at += 12 + length;
  }
  return out;
}
const chunkCrcOk = (bytes: Uint8Array, c: PngChunk) =>
  crc32(bytes.subarray(c.at + 4, c.at + 8 + c.length))
    === new DataView(bytes.buffer, bytes.byteOffset).getUint32(c.at + 8 + c.length);

/** Whether decoded EXIF or XMP bytes hold a position (before any clearing). */
function holdsPosition(bytes: Uint8Array): boolean {
  let found = false;
  eachTiff(bytes, (i) => { if (tiffGps(bytes, i, false).left) found = true; });
  return found || xmpPositionLeft(latin1(bytes));
}

/**
 * ImageMagick's "Raw profile type exif|app1|xmp": `\n<name>\n   <length>\n<hex…>`.
 * Returns the decoded bytes and where each hex digit sits, so an edit can be
 * written back in place.
 */
function rawProfile(text: Uint8Array): { bytes: Uint8Array; digits: number[] } | null {
  const head = /^\n?[\w-]*\n\s*(\d+)\n/.exec(latin1(text.subarray(0, 64)));
  if (!head) return null;
  const n = Number(head[1]);
  const digits: number[] = [];
  for (let i = head[0].length; i < text.length && digits.length < n * 2; i++) {
    const c = text[i] | 32;
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66)) digits.push(i);
  }
  if (digits.length < n * 2) return null;
  const bytes = new Uint8Array(n);
  for (let k = 0; k < n; k++) bytes[k] = parseInt(String.fromCharCode(text[digits[2 * k]], text[digits[2 * k + 1]]), 16);
  return { bytes, digits };
}

/** Compressed PNG text that may hold a position; checked by inflating it. */
interface Compressed { keyword: string; data: Uint8Array }

/**
 * PNG text chunks: `exif:GPSLatitude\0…` (ImageMagick) and the like are
 * blanked, and so is the GPS inside an uncompressed raw profile. Compressed
 * text cannot be edited in place: those that may hold a position are
 * returned for photoLocationLeft to inflate and read.
 */
function pngText(bytes: Uint8Array, clear: boolean): { cleared: boolean; left: boolean; compressed: Compressed[] } {
  let cleared = false;
  let left = false;
  const compressed: Compressed[] = [];
  for (const c of pngChunks(bytes)) {
    if (c.kind !== 'tEXt' && c.kind !== 'zTXt' && c.kind !== 'iTXt') continue;
    const body = bytes.subarray(c.at + 8, c.at + 8 + c.length);
    const nul = body.indexOf(0);
    if (nul <= 0) continue;
    const keyword = latin1(body.subarray(0, nul));
    const gpsKey = /gps/i.test(keyword);
    const profile = /^(raw profile type (exif|app1|xmp)|xml:com\.adobe\.xmp)$/i.test(keyword);
    if (!gpsKey && !profile) continue;
    // tEXt: keyword\0text. zTXt: keyword\0 method data.
    // iTXt: keyword\0 flag method language\0 translated\0 text.
    let from = nul + 1;
    let isCompressed = c.kind === 'zTXt';
    if (c.kind === 'zTXt') from = nul + 2;
    if (c.kind === 'iTXt') {
      isCompressed = body[nul + 1] === 1;
      const lang = body.indexOf(0, nul + 3);
      const translated = lang < 0 ? -1 : body.indexOf(0, lang + 1);
      if (translated < 0) { left = true; continue; }
      from = translated + 1;
    }
    const value = body.subarray(from);
    if (isCompressed) {
      compressed.push({ keyword, data: value });
      continue;
    }
    if (/^raw profile type/i.test(keyword)) {
      const raw = rawProfile(value);
      if (!raw) { left = true; continue; }
      if (clear) {
        const before = raw.bytes.slice();
        eachTiff(raw.bytes, (i) => { tiffGps(raw.bytes, i, true); });
        clearXmpGps(raw.bytes);
        raw.bytes.forEach((b, k) => {
          if (b === before[k]) return;
          const hex = b.toString(16).padStart(2, '0');
          value[raw.digits[2 * k]] = hex.charCodeAt(0);
          value[raw.digits[2 * k + 1]] = hex.charCodeAt(1);
          cleared = true;
        });
      } else if (holdsPosition(raw.bytes)) {
        left = true;
      }
      continue;
    }
    if (!gpsKey) continue; // uncompressed XMP is plain text: clearXmpGps reads it
    if (clear && latin1(value).trim() !== '') {
      value.fill(0x20);
      cleared = true;
    } else if (!clear && /[1-9]/.test(latin1(value))) {
      left = true;
    }
  }
  return { cleared, left, compressed };
}

/** zlib inflate with the platform's DecompressionStream; null if it cannot. */
async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** Whether a compressed PNG text chunk holds a position; true if it cannot be read. */
async function compressedHoldsPosition(c: Compressed): Promise<boolean> {
  const text = await inflate(c.data);
  if (!text) return true;
  if (/^raw profile type/i.test(c.keyword)) {
    const raw = rawProfile(text);
    return !raw || holdsPosition(raw.bytes);
  }
  if (/^xml:com\.adobe\.xmp$/i.test(c.keyword)) return holdsPosition(text);
  return /[1-9]/.test(latin1(text));
}

/** ISO 6709, as cameras write it: `+19.4326-099.1332+2240.000/`. */
const ISO_6709 = /[+-]\d{2,6}(?:\.\d+)?[+-]\d{3,7}(?:\.\d+)?(?:[+-]\d+(?:\.\d+)?)?(?:CRS[\w-]*)?\//g;
const ISO_6709_LOOSE = /[+-]\d{2}(?:\.\d+)?[+-]\d{3}(?:\.\d+)?/g;
const MAX_LOCI = 64 * 1024;

/** Clears the location atoms of an MP4/MOV metadata box. */
function clearMovieLocation(bytes: Uint8Array): boolean {
  let cleared = false;
  const text = latin1(bytes);
  for (const m of text.matchAll(ISO_6709)) {
    for (let i = m.index; i < m.index + m[0].length; i++) {
      if (bytes[i] >= 0x30 && bytes[i] <= 0x39) bytes[i] = 0x30;
    }
    cleared = true;
  }
  // 3GPP `loci`: size, 'loci', version+flags, then name and binary position.
  for (let at = text.indexOf('loci'); at !== -1; at = text.indexOf('loci', at + 4)) {
    if (at < 4) continue;
    const size = new DataView(bytes.buffer, bytes.byteOffset + at - 4, 4).getUint32(0);
    if (size < 24 || size > MAX_LOCI || at - 4 + size > bytes.length) continue;
    bytes.fill(0, at + 8, at - 4 + size);
    cleared = true;
  }
  return cleared;
}

/** A movie position left after clearMovieLocation: a `©xyz` or Apple ISO 6709 value it did not read. */
function movieLocationLeft(bytes: Uint8Array): boolean {
  const text = latin1(bytes);
  for (let at = text.indexOf('\xa9xyz'); at !== -1; at = text.indexOf('\xa9xyz', at + 4)) {
    if (at < 4) return true;
    const size = new DataView(bytes.buffer, bytes.byteOffset + at - 4, 4).getUint32(0);
    if (size < 8 || at - 4 + size > bytes.length) return true;
    if (/[1-9]/.test(text.slice(at + 4, at - 4 + size))) return true;
  }
  if (text.includes('location.ISO6709')) {
    const ilst = text.indexOf('ilst');
    if (ilst < 4) return true;
    const size = new DataView(bytes.buffer, bytes.byteOffset + ilst - 4, 4).getUint32(0);
    const values = text.slice(ilst + 4, Math.min(text.length, ilst - 4 + size));
    for (const m of values.matchAll(ISO_6709_LOOSE)) if (/[1-9]/.test(m[0])) return true;
  }
  return false;
}

/** Clears the location in a photo's bytes, in place. True if it had one. */
export function clearPhotoLocation(bytes: Uint8Array): boolean {
  const png = isPng(bytes);
  // Fix only the checksums this edit breaks; a chunk that was already bad stays as it was.
  const crcWasOk = png ? pngChunks(bytes).filter((c) => chunkCrcOk(bytes, c)) : [];
  let cleared = false;
  eachTiff(bytes, (i) => { if (tiffGps(bytes, i, true).cleared) cleared = true; });
  if (clearXmpGps(bytes)) cleared = true;
  if (png && pngText(bytes, true).cleared) cleared = true;
  for (const c of crcWasOk) {
    if (chunkCrcOk(bytes, c)) continue;
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(c.at + 8 + c.length, crc32(bytes.subarray(c.at + 4, c.at + 8 + c.length)));
  }
  return cleared;
}

/**
 * True if, after clearPhotoLocation, the bytes still claim a position: a GPS
 * block it could not read, a position nested in XMP, or compressed PNG text
 * that holds one (or cannot be read).
 */
export async function photoLocationLeft(bytes: Uint8Array): Promise<boolean> {
  if (holdsPosition(bytes)) return true;
  if (!isPng(bytes)) return false;
  const png = pngText(bytes, false);
  if (png.left) return true;
  for (const c of png.compressed) if (await compressedHoldsPosition(c)) return true;
  return false;
}

const PHOTO_BRANDS = /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1|avif|avis)/;
/** Boxes that hold the recording itself, never its description. */
const DATA_BOXES = new Set(['mdat', 'free', 'skip', 'wide', 'ftyp', 'moof']);
/** Sample tables: offsets and sizes of the recording, never a place. */
const TABLE_BOXES = new Set(['stco', 'co64', 'stsz', 'stz2', 'stts', 'stss', 'ctts', 'stsc', 'sdtp', 'sgpd', 'sbgp', 'saiz', 'saio', 'stps']);
/** Boxes made only of other boxes: a large one is walked, not read whole. */
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex']);
const MAX_METADATA_BOX = 64 * 1024 * 1024;
const MOVIE_FIRST_BOXES = new Set(['moov', 'wide', 'mdat', 'free', 'skip', 'pnot']);

/** Clears the location boxes between `from` and `to`; edited boxes go to `edits`. */
async function walkMovie(blob: Blob, from: number, to: number, edits: Array<{ at: number; bytes: Uint8Array }>): Promise<void> {
  for (let at = from; at + 8 <= to;) {
    const head = new DataView(await blob.slice(at, at + 16).arrayBuffer());
    let size = head.getUint32(0);
    const kind = latin1(new Uint8Array(head.buffer, 4, 4));
    let header = 8;
    if (size === 1 && head.byteLength === 16) { size = head.getUint32(8) * 2 ** 32 + head.getUint32(12); header = 16; }
    if (size === 0) size = to - at;
    if (size < header) break;
    if (DATA_BOXES.has(kind) || TABLE_BOXES.has(kind)) {
      // the recording and its index: nothing to read
    } else if (size <= MAX_METADATA_BOX) {
      const box = new Uint8Array(await blob.slice(at, at + size).arrayBuffer());
      const movie = clearMovieLocation(box);
      const xmp = clearXmpGps(box);
      if (movieLocationLeft(box) || xmpPositionLeft(latin1(box))) throw new LocationNotClearedError();
      if (xmp || movie) edits.push({ at, bytes: box });
    } else if (CONTAINER_BOXES.has(kind)) {
      await walkMovie(blob, at + header, Math.min(to, at + size), edits);
    } else {
      // A description too large to read cannot be checked: refuse it.
      throw new LocationNotClearedError();
    }
    at += size;
  }
}

async function clearMovie(blob: Blob): Promise<Blob> {
  const edits: Array<{ at: number; bytes: Uint8Array }> = [];
  await walkMovie(blob, 0, blob.size, edits);
  if (edits.length === 0) return blob;
  const parts: BlobPart[] = [];
  let kept = 0;
  for (const e of edits.sort((a, b) => a.at - b.at)) {
    parts.push(blob.slice(kept, e.at), e.bytes as Uint8Array<ArrayBuffer>);
    kept = e.at + e.bytes.length;
  }
  return new Blob([...parts, blob.slice(kept)], { type: blob.type });
}

/**
 * The same file without its location. Returns `blob` itself if it had none.
 * Throws LocationNotClearedError if a position is left that it cannot clear.
 */
export async function withoutLocation(blob: Blob): Promise<Blob> {
  const head = latin1(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
  const first = head.slice(4, 8);
  // Older QuickTime files start with the movie or data box, not ftyp.
  if ((first === 'ftyp' && !PHOTO_BRANDS.test(head.slice(8))) || MOVIE_FIRST_BOXES.has(first)) return clearMovie(blob);
  const photo = blob.type.startsWith('image/')
    || head.slice(4, 8) === 'ftyp' || head.startsWith('\xff\xd8') || head.startsWith('\x89PNG') || head.startsWith('RIFF');
  // A recording can be hundreds of MB and has no EXIF: leave it on disk.
  if (!photo || blob.type.startsWith('audio/') || blob.type.startsWith('video/')) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const cleared = clearPhotoLocation(bytes);
  if (await photoLocationLeft(bytes)) throw new LocationNotClearedError();
  return cleared ? new Blob([bytes], { type: blob.type }) : blob;
}

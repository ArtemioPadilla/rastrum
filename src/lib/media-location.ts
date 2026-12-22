/**
 * Removes the place a camera wrote inside a photo or video, so a published
 * file never says more than the observation's own (maybe obscured) point.
 *
 * Edits bytes in place and never changes the length, so it needs no decoder
 * and works for what a browser cannot re-encode (HEIC, video). It clears the
 * EXIF GPS block, GPS fields in XMP, and the MP4/MOV location atoms. Dates,
 * camera data and orientation stay.
 *
 * cli/src/media-location.ts is a copy: the CLI is its own package. A unit
 * test keeps the two identical.
 */

const latin1 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
};

/** Bytes per component, by TIFF field type. */
const TIFF_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const GPS_IFD_TAG = 0x8825;

/** Clears the GPS block of the TIFF structure at `start`. */
function clearTiffGps(bytes: Uint8Array, start: number): boolean {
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
  for (let ifd = u32(4), hops = 0; ifd !== 0 && hops < 8; hops++) {
    const list = entries(ifd);
    if (list.length === 0) break;
    for (const entry of list) {
      if (u16(entry) !== GPS_IFD_TAG) continue;
      const gps = u32(entry + 8);
      const fields = entries(gps);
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
    ifd = u32(ifd + 2 + list.length * 12);
  }
  return cleared;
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

/** ISO 6709, as cameras write it: `+19.4326-099.1332+2240.000/`. */
const ISO_6709 = /[+-]\d{2,6}(?:\.\d+)?[+-]\d{3,7}(?:\.\d+)?(?:[+-]\d+(?:\.\d+)?)?(?:CRS[\w-]*)?\//g;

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
    if (size < 24 || size > 1024 || at - 4 + size > bytes.length) continue;
    bytes.fill(0, at + 8, at - 4 + size);
    cleared = true;
  }
  return cleared;
}

/** Clears the location in a photo's bytes, in place. True if it had one. */
export function clearPhotoLocation(bytes: Uint8Array): boolean {
  let cleared = false;
  for (let i = 0; i + 8 < bytes.length; i++) {
    const little = bytes[i] === 0x49 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x2a && bytes[i + 3] === 0;
    const big = bytes[i] === 0x4d && bytes[i + 1] === 0x4d && bytes[i + 2] === 0 && bytes[i + 3] === 0x2a;
    if ((little || big) && clearTiffGps(bytes, i)) cleared = true;
  }
  return clearXmpGps(bytes) || cleared;
}

const PHOTO_BRANDS = /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1|avif|avis)/;
/** Boxes that hold the recording itself, never its description. */
const DATA_BOXES = new Set(['mdat', 'free', 'skip', 'wide', 'ftyp', 'moof']);
const MAX_METADATA_BOX = 64 * 1024 * 1024;

async function clearMovie(blob: Blob): Promise<Blob> {
  const parts: BlobPart[] = [];
  let cleared = false;
  let kept = 0;
  for (let at = 0; at + 8 <= blob.size;) {
    const head = new DataView(await blob.slice(at, at + 16).arrayBuffer());
    let size = head.getUint32(0);
    const kind = latin1(new Uint8Array(head.buffer, 4, 4));
    if (size === 1 && head.byteLength === 16) size = head.getUint32(8) * 2 ** 32 + head.getUint32(12);
    if (size === 0) size = blob.size - at;
    if (size < 8) break;
    if (!DATA_BOXES.has(kind) && size <= MAX_METADATA_BOX) {
      const box = new Uint8Array(await blob.slice(at, at + size).arrayBuffer());
      const movie = clearMovieLocation(box);
      if (clearXmpGps(box) || movie) {
        parts.push(blob.slice(kept, at), box);
        kept = at + size;
        cleared = true;
      }
    }
    at += size;
  }
  return cleared ? new Blob([...parts, blob.slice(kept)], { type: blob.type }) : blob;
}

/** The same file without its location. Returns `blob` itself if it had none. */
export async function withoutLocation(blob: Blob): Promise<Blob> {
  const head = latin1(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
  if (head.slice(4, 8) === 'ftyp' && !PHOTO_BRANDS.test(head.slice(8))) return clearMovie(blob);
  const photo = blob.type.startsWith('image/')
    || head.slice(4, 8) === 'ftyp' || head.startsWith('\xff\xd8') || head.startsWith('\x89PNG') || head.startsWith('RIFF');
  // A recording can be hundreds of MB and has no EXIF: leave it on disk.
  if (!photo || blob.type.startsWith('audio/') || blob.type.startsWith('video/')) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return clearPhotoLocation(bytes) ? new Blob([bytes], { type: blob.type }) : blob;
}

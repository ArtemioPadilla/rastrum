import type { AtlasFace } from './font-atlas';

// A tiny indexed-colour raster: solid fills plus pre-rasterised glyph masks
// (font-atlas.ts), encoded as an 8-bit palette PNG. Everything is integer
// work over one byte per pixel, so a 1200x630 card stays well inside the
// Workers free-plan CPU budget without a WASM renderer.

export type Rgb = number; // 0xRRGGBB

interface DecodedFace {
  face: AtlasFace;
  bytes: Uint8Array;
}

const decoded = new WeakMap<AtlasFace, DecodedFace>();

function decodeFace(face: AtlasFace): DecodedFace {
  let d = decoded.get(face);
  if (!d) {
    const bin = atob(face.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    d = { face, bytes };
    decoded.set(face, d);
  }
  return d;
}

// Characters outside the atlas lose their diacritics (NFD) or become '?'.
export function glyphFor(face: AtlasFace, ch: string) {
  const direct = face.glyphs[ch];
  if (direct) return direct;
  const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (base && face.glyphs[base]) return face.glyphs[base];
  return face.glyphs['?'];
}

export function measure(face: AtlasFace, text: string): number {
  let w = 0;
  for (const ch of text) w += glyphFor(face, ch)[0];
  return w;
}

// Longest prefix that fits, with an ellipsis when it had to cut.
export function fitText(face: AtlasFace, text: string, maxWidth: number): string {
  if (measure(face, text) <= maxWidth) return text;
  const chars = Array.from(text);
  const ell = '…';
  const ellW = measure(face, ell);
  let w = 0;
  let out = '';
  for (const ch of chars) {
    const cw = glyphFor(face, ch)[0];
    if (w + cw + ellW > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out.trimEnd() + ell;
}

// Greedy word wrap into at most maxLines lines; the last line is fitted.
export function wrapText(face: AtlasFace, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  let i = 0;
  for (; i < words.length; i++) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (measure(face, candidate) <= maxWidth || !current) {
      current = candidate;
      continue;
    }
    if (lines.length === maxLines - 1) break;
    lines.push(current);
    current = words[i];
  }
  const rest = i < words.length ? `${current} ${words.slice(i).join(' ')}` : current;
  lines.push(fitText(face, rest, maxWidth));
  return lines.filter(Boolean);
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  private palette: Rgb[] = [];
  private index = new Map<Rgb, number>();

  constructor(width: number, height: number, background: Rgb) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height);
    this.colour(background);
  }

  colour(rgb: Rgb): number {
    let i = this.index.get(rgb);
    if (i === undefined) {
      if (this.palette.length >= 256) {
        // Nearest existing entry: never reached by the card layout, but an
        // overflow must degrade gracefully rather than corrupt the image.
        return this.nearest(rgb);
      }
      i = this.palette.length;
      this.palette.push(rgb);
      this.index.set(rgb, i);
    }
    return i;
  }

  private nearest(rgb: Rgb): number {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < this.palette.length; i++) {
      const p = this.palette[i];
      const d =
        (((p >> 16) & 255) - ((rgb >> 16) & 255)) ** 2 +
        (((p >> 8) & 255) - ((rgb >> 8) & 255)) ** 2 +
        ((p & 255) - (rgb & 255)) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  get paletteSize(): number {
    return this.palette.length;
  }

  fillRect(x: number, y: number, w: number, h: number, rgb: Rgb): void {
    const c = this.colour(rgb);
    const x0 = Math.max(0, x);
    const x1 = Math.min(this.width, x + w);
    for (let row = Math.max(0, y); row < Math.min(this.height, y + h); row++) {
      this.pixels.fill(c, row * this.width + x0, row * this.width + x1);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, t: number, rgb: Rgb): void {
    this.fillRect(x, y, w, t, rgb);
    this.fillRect(x, y + h - t, w, t, rgb);
    this.fillRect(x, y, t, h, rgb);
    this.fillRect(x + w - t, y, t, h, rgb);
  }

  // Draws text with its baseline at `baseline`; returns the advance.
  drawText(face: AtlasFace, text: string, x: number, baseline: number, rgb: Rgb): number {
    const { bytes } = decodeFace(face);
    const top = baseline - face.ascent;
    const blendCache = new Map<number, number>();
    let pen = x;
    for (const ch of text) {
      const [advance, ox, oy, w, h, offset] = glyphFor(face, ch);
      const stride = Math.ceil(w / 2);
      for (let gy = 0; gy < h; gy++) {
        const py = top + oy + gy;
        if (py < 0 || py >= this.height) continue;
        for (let gx = 0; gx < w; gx++) {
          const px = pen + ox + gx;
          if (px < 0 || px >= this.width) continue;
          const byte = bytes[offset + gy * stride + (gx >> 1)];
          const a = gx & 1 ? byte & 15 : byte >> 4;
          if (a === 0) continue;
          const p = py * this.width + px;
          const under = this.pixels[p];
          const key = (under << 4) | a;
          let c = blendCache.get(key);
          if (c === undefined) {
            c = a === 15 ? this.colour(rgb) : this.colour(blend(this.palette[under], rgb, a / 15));
            blendCache.set(key, c);
          }
          this.pixels[p] = c;
        }
      }
      pen += advance;
    }
    return pen - x;
  }

  async toPng(): Promise<Uint8Array<ArrayBuffer>> {
    const { width, height } = this;
    const raw = new Uint8Array(height * (width + 1));
    for (let y = 0; y < height; y++) {
      raw[y * (width + 1)] = 0; // filter: None
      raw.set(this.pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
    }
    const idat = await deflate(raw);

    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, width);
    dv.setUint32(4, height);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 3; // colour type: indexed
    const plte = new Uint8Array(this.palette.length * 3);
    this.palette.forEach((c, i) => {
      plte[i * 3] = (c >> 16) & 255;
      plte[i * 3 + 1] = (c >> 8) & 255;
      plte[i * 3 + 2] = c & 255;
    });

    return concat([
      PNG_SIGNATURE,
      chunk('IHDR', ihdr),
      chunk('PLTE', plte),
      chunk('IDAT', idat),
      chunk('IEND', new Uint8Array(0)),
    ]);
  }
}

export const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function blend(bg: Rgb, fg: Rgb, a: number): Rgb {
  const mix = (shift: number) =>
    Math.round(((bg >> shift) & 255) * (1 - a) + ((fg >> shift) & 255) * a);
  return (mix(16) << 16) | (mix(8) << 8) | mix(0);
}

async function deflate(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  // 'deflate' is the zlib-wrapped stream PNG's IDAT expects.
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

let crcTable: Uint32Array | undefined;

export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

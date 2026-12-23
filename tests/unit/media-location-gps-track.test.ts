/**
 * GPS tracks inside a recording (GoPro 'gpmd', DJI 'djmd'/'dbgi', 'camm'):
 * their samples, in mdat, are zeroed in place by following the track's
 * sample tables; picture and sound samples stay byte for byte. A file whose
 * tables cannot be followed is refused. Synthetic files, built here.
 */
import { describe, it, expect } from 'vitest';
import { withoutLocation, LocationNotClearedError } from '../../src/lib/media-location';

const enc = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const u64 = (n: number) => { const b = new Uint8Array(8); const v = new DataView(b.buffer); v.setUint32(0, Math.floor(n / 2 ** 32)); v.setUint32(4, n >>> 0); return b; };
const cat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const box = (kind: string, ...parts: Uint8Array[]) => { const body = cat(...parts); return cat(u32(8 + body.length), enc(kind), body); };
const full = (kind: string, ...parts: Uint8Array[]) => box(kind, u32(0), ...parts);

/** A position as a camera would write it in a sample: easy to look for. */
const POSITION = '+19.4326-099.1332+2240/';

interface Track {
  entry: string;
  /** Sample bodies, in order. */
  samples: Uint8Array[];
  /** Samples per chunk (all chunks the same). */
  perChunk: number;
  co64?: boolean;
  fixedSize?: boolean;
  handlerName?: string;
}

interface Built { bytes: Uint8Array; ranges: Record<string, Array<[number, number]>> }

/**
 * ftyp, then mdat with the tracks' chunks interleaved, then moov (or moov
 * first). `tweak` edits a track's tables before they are boxed.
 */
function build(tracks: Track[], opts: {
  moovFirst?: boolean;
  tweak?: (t: { entry: string; stsz: Uint8Array; stsc: Uint8Array; stco: Uint8Array }) => { stsz?: Uint8Array; stsc?: Uint8Array; stco?: Uint8Array; extra?: Uint8Array[]; last?: 'stsc' | 'stsz' | 'stco' };
  moovExtra?: Uint8Array[];
} = {}): Built {
  const ftyp = box('ftyp', enc('isom'), u32(0), enc('isommp41'));
  // Chunks, interleaved one per track in turn.
  const chunks = tracks.map((t) => {
    const out: Uint8Array[][] = [];
    for (let i = 0; i < t.samples.length; i += t.perChunk) out.push(t.samples.slice(i, i + t.perChunk));
    return out;
  });
  const order: Array<[number, number]> = [];
  for (let c = 0; chunks.some((x) => c < x.length); c++) chunks.forEach((x, t) => { if (c < x.length) order.push([t, c]); });

  const makeMoov = (mdatBody: number) => {
    const offsets = tracks.map(() => [] as number[]);
    let at = mdatBody;
    const ranges: Record<string, Array<[number, number]>> = {};
    for (const [t, c] of order) {
      offsets[t][c] = at;
      for (const s of chunks[t][c]) { (ranges[tracks[t].entry] ??= []).push([at, at + s.length]); at += s.length; }
    }
    const traks = tracks.map((t, i) => {
      const fixed = t.fixedSize ? t.samples[0].length : 0;
      let stsz: Uint8Array = full('stsz', u32(fixed), u32(t.samples.length), ...(fixed ? [] : t.samples.map((s) => u32(s.length))));
      // One run per change in samples per chunk (the last chunk may hold fewer).
      const per = chunks[i].map((c) => c.length);
      const runs = per.flatMap((n, c) => (c === 0 || n !== per[c - 1] ? [[c + 1, n]] : []));
      let stsc: Uint8Array = full('stsc', u32(runs.length), ...runs.flatMap(([first, n]) => [u32(first), u32(n), u32(1)]));
      let stco: Uint8Array = t.co64
        ? full('co64', u32(offsets[i].length), ...offsets[i].map(u64))
        : full('stco', u32(offsets[i].length), ...offsets[i].map(u32));
      let extra: Uint8Array[] = [];
      let last: 'stsc' | 'stsz' | 'stco' | undefined;
      if (opts.tweak) {
        const r = opts.tweak({ entry: t.entry, stsz, stsc, stco });
        stsz = r.stsz ?? stsz; stsc = r.stsc ?? stsc; stco = r.stco ?? stco; extra = r.extra ?? []; last = r.last;
      }
      const stsd = full('stsd', u32(1), box(t.entry, new Uint8Array(8)));
      const named = { stsc, stsz, stco };
      const ordered = (['stsc', 'stsz', 'stco'] as const).filter((k) => k !== last).map((k) => named[k]);
      if (last) ordered.push(named[last]);
      const stbl = box('stbl', stsd, full('stts', u32(0)), ...extra, ...ordered);
      const hdlr = full('hdlr', u32(0), enc(t.entry === 'avc1' ? 'vide' : t.entry === 'mp4a' ? 'soun' : 'meta'), new Uint8Array(12), enc(`${t.handlerName ?? 'handler'}\0`));
      return box('trak', full('tkhd', new Uint8Array(80)), box('mdia', full('mdhd', new Uint8Array(20)), hdlr, box('minf', stbl)));
    });
    return { moov: box('moov', full('mvhd', new Uint8Array(96)), ...traks, ...(opts.moovExtra ?? [])), ranges };
  };

  const mdatBody = cat(...order.flatMap(([t, c]) => chunks[t][c]));
  if (opts.moovFirst) {
    const size = makeMoov(0).moov.length;
    const { moov, ranges } = makeMoov(ftyp.length + size + 8);
    return { bytes: cat(ftyp, moov, box('mdat', mdatBody)), ranges };
  }
  const { moov, ranges } = makeMoov(ftyp.length + 8);
  return { bytes: cat(ftyp, box('mdat', mdatBody), moov), ranges };
}

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const video = () => ({ entry: 'avc1', samples: [fill(300, 0x11), fill(280, 0x12), fill(310, 0x13), fill(290, 0x14)], perChunk: 2 });
const sound = () => ({ entry: 'mp4a', samples: [fill(64, 0x21), fill(64, 0x22), fill(64, 0x23), fill(64, 0x24)], perChunk: 1, fixedSize: true });
const gps = (entry: string, extra: Partial<Track> = {}): Track => ({
  entry,
  samples: [enc(`GPS5${POSITION}a`), enc(`GPS5${POSITION}bb`), enc(`GPS5${POSITION}ccc`)],
  perChunk: 1,
  ...extra,
});

const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const run = async (bytes: Uint8Array) => new Uint8Array(await (await withoutLocation(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }))).arrayBuffer());

/** Bytes outside `ranges` are unchanged, bytes inside are zero. */
function expectOnlyZeroed(before: Uint8Array, after: Uint8Array, ranges: Array<[number, number]>) {
  expect(after.length).toBe(before.length);
  const inside = (i: number) => ranges.some(([a, b]) => i >= a && i < b);
  for (let i = 0; i < before.length; i++) {
    if (inside(i)) expect(after[i]).toBe(0);
    else if (after[i] !== before[i]) throw new Error(`byte ${i} changed outside the GPS samples`);
  }
}

describe('GPS tracks in recordings', () => {
  for (const entry of ['gpmd', 'djmd', 'dbgi', 'camm']) {
    it(`zeroes a ${entry} track's samples and leaves picture and sound as they were`, async () => {
      const { bytes, ranges } = build([video(), sound(), gps(entry)]);
      expect(text(bytes)).toContain(POSITION);
      const after = await run(bytes);
      expect(text(after)).not.toContain(POSITION);
      expectOnlyZeroed(bytes, after, ranges[entry]);
      for (const k of ['avc1', 'mp4a']) for (const [a, b] of ranges[k]) expect(after.slice(a, b)).toEqual(bytes.slice(a, b));
    });
  }

  it('follows co64, several samples per chunk and a fixed sample size', async () => {
    for (const extra of [{ co64: true }, { perChunk: 2 }, { perChunk: 3 }, { fixedSize: true, samples: [enc(`X${POSITION}`), enc(`Y${POSITION}`)] }]) {
      const { bytes, ranges } = build([video(), gps('gpmd', extra)]);
      const after = await run(bytes);
      expect(text(after)).not.toContain(POSITION);
      expectOnlyZeroed(bytes, after, ranges.gpmd);
    }
  });

  it('reads the tables when the movie box comes first', async () => {
    const { bytes, ranges } = build([video(), gps('djmd')], { moovFirst: true });
    const after = await run(bytes);
    expectOnlyZeroed(bytes, after, ranges.djmd);
  });

  it('leaves a recording without a GPS track alone', async () => {
    const { bytes } = build([video(), sound()]);
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' });
    expect(await withoutLocation(blob)).toBe(blob);
  });

  it('a GPS name elsewhere (user data, a handler name) does not make a track a GPS track', async () => {
    const { bytes } = build([{ ...video(), handlerName: 'gpmd camm' }], { moovExtra: [box('udta', enc('gpmd camm'))] });
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' });
    expect(await withoutLocation(blob)).toBe(blob);
  });
});

describe('a GPS track whose tables cannot be followed is refused', () => {
  const refused = async (bytes: Uint8Array) => {
    await expect(withoutLocation(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }))).rejects.toBeInstanceOf(LocationNotClearedError);
  };
  const onGps = (f: (t: { stsz: Uint8Array; stsc: Uint8Array; stco: Uint8Array }) => ReturnType<NonNullable<Parameters<typeof build>[1]>['tweak'] & object>) =>
    (t: { entry: string; stsz: Uint8Array; stsc: Uint8Array; stco: Uint8Array }) => (t.entry === 'gpmd' ? f(t) : {});
  const set = (b: Uint8Array, at: number, n: number) => { const c = b.slice(); new DataView(c.buffer).setUint32(at, n); return c; };

  it('more samples than the size table holds', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsz }) => ({ stsz: set(stsz, 16, 9) })) }).bytes);
  });
  it('more chunks than the offset table holds', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stco }) => ({ stco: set(stco, 12, 50) })) }).bytes);
  });
  it('samples per chunk that do not add up to the sample count', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsc }) => ({ stsc: set(stsc, 20, 2) })) }).bytes);
  });
  it('a first chunk other than 1', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsc }) => ({ stsc: set(stsc, 16, 2) })) }).bytes);
  });
  it('a sample outside the data box', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stco }) => ({ stco: set(stco, 16, 4) })) }).bytes);
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stco }) => ({ stco: set(stco, 16, 0xfffffff0) })) }).bytes);
  });
  it('a compact size table (stz2) it does not read', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsz }) => ({ stsz: cat(stsz.slice(0, 4), enc('stz2'), stsz.slice(8)) })) }).bytes);
  });
  it('no chunk offsets', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stco }) => ({ stco: cat(stco.slice(0, 4), enc('xxxx'), stco.slice(8)) })) }).bytes);
  });
  it('a fragmented recording (samples described by moof)', async () => {
    await refused(build([video(), gps('gpmd')], { moovExtra: [box('mvex', full('trex', new Uint8Array(20)))] }).bytes);
  });
  it('a box inside the track that overruns its parent', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(() => ({ extra: [cat(u32(4096), enc('free'))] })) }).bytes);
  });
  it('chunks that hold fewer samples than the size table lists', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsz }) => ({ stsz: cat(set(stsz, 0, stsz.length + 4), u32(9)).map((b, i, a) => (i === 19 ? 4 : b)) })) }).bytes);
  });
  it('a first chunk other than 1, even when the counts agree', async () => {
    // Chunk 1 (a GPS sample with a position) would be skipped.
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsc, stsz }) => ({ stsc: set(stsc, 16, 2), stsz: set(stsz, 16, 2) })) }).bytes);
  });
  it('a size table shorter than the samples its chunks hold, at the end of the file', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsz, stsc }) => ({ stsz: set(stsz, 16, 300), stsc: set(stsc, 20, 100), last: 'stsz' })) }).bytes);
  });
  it('an offset table shorter than its count, at the end of the file', async () => {
    const stsc = full('stsc', u32(2), u32(1), u32(1), u32(1), u32(4), u32(0), u32(1));
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stco }) => ({ stco: set(stco, 12, 500), stsc, last: 'stco' })) }).bytes);
  });
  it('a run table shorter than its count, at the end of the file', async () => {
    await refused(build([video(), gps('gpmd')], { tweak: onGps(({ stsc }) => ({ stsc: set(stsc, 12, 5000), last: 'stsc' })) }).bytes);
  });
  it('GPS samples that add up to more than it will hold in memory', async () => {
    const big: Track = { entry: 'gpmd', samples: [new Uint8Array(65 * 1024 * 1024)], perChunk: 1, fixedSize: true };
    await refused(build([big]).bytes);
  });
  it('a truncated file', async () => {
    const { bytes } = build([video(), gps('gpmd')]);
    await refused(bytes.slice(0, bytes.length - 20));
  });
});

describe('fuzzed sample tables', () => {
  it('never loops, never reads out of bounds, and either clears or refuses', async () => {
    let seed = 1234567;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    const pick = () => [0, 1, 2, 3, 7, 255, 65536, 2 ** 31, 2 ** 32 - 1][Math.floor(rand() * 9)];
    for (let i = 0; i < 400; i++) {
      const { bytes } = build([video(), gps(rand() < 0.5 ? 'gpmd' : 'djmd', { perChunk: 1 + Math.floor(rand() * 3), co64: rand() < 0.3 })], {
        tweak: (t) => {
          if (t.entry === 'avc1' || t.entry === 'mp4a') return {};
          const which = ['stsz', 'stsc', 'stco'][Math.floor(rand() * 3)] as 'stsz' | 'stsc' | 'stco';
          const b = t[which].slice();
          const at = 12 + 4 * Math.floor(rand() * Math.max(1, (b.length - 12) / 4));
          if (at + 4 <= b.length) new DataView(b.buffer).setUint32(at, pick());
          return { [which]: b };
        },
      });
      const started = Date.now();
      try {
        const after = await run(bytes);
        expect(after.length).toBe(bytes.length);
      } catch (e) {
        if (!(e instanceof LocationNotClearedError)) throw e;
      }
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});

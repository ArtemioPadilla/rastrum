/**
 * Pure parts of scripts/media-location-sample.ts: what format a file is and
 * whether it carries a position. Counts only; never a URL, id or position.
 */
import { LocationNotClearedError, withoutLocation } from '../../src/lib/media-location';

export type Format = 'jpeg' | 'png' | 'webp' | 'heic' | 'avif' | 'mp4' | 'mov' | 'audio' | 'other';
export type Finding = 'position' | 'position_unclearable' | 'none';

export function formatOf(head: Uint8Array): Format {
  const s = String.fromCharCode(...head.subarray(0, 16));
  if (s.startsWith('\xff\xd8')) return 'jpeg';
  if (s.startsWith('\x89PNG')) return 'png';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'webp';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'audio';
  if (s.startsWith('OggS') || s.startsWith('ID3') || s.startsWith('\x1aE\xdf\xa3')) return 'audio';
  const box = s.slice(4, 8);
  if (box === 'ftyp') {
    const brand = s.slice(8, 12);
    if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(brand)) return 'heic';
    if (/^(avif|avis)$/.test(brand)) return 'avif';
    if (brand === 'qt  ') return 'mov';
    if (/^(M4A |M4B )$/.test(brand)) return 'audio';
    return 'mp4';
  }
  if (['moov', 'wide', 'mdat', 'free', 'skip', 'pnot'].includes(box)) return 'mov';
  return 'other';
}

/** Whether the served file still carries a position (it is never changed). */
export async function findingOf(blob: Blob): Promise<Finding> {
  try {
    return (await withoutLocation(blob)) === blob ? 'none' : 'position';
  } catch (err) {
    if (err instanceof LocationNotClearedError) return 'position_unclearable';
    throw err;
  }
}

export interface Row { files: number; position: number; position_unclearable: number }
export type Tally = Partial<Record<Format, Row>>;

export function add(tally: Tally, format: Format, finding: Finding): void {
  const row = (tally[format] ??= { files: 0, position: 0, position_unclearable: 0 });
  row.files++;
  if (finding !== 'none') row[finding]++;
}

export function render(tally: Tally, extra: Record<string, number>): string {
  const lines = ['format  files  with_position  position_unclearable'];
  for (const [format, row] of Object.entries(tally).sort()) {
    lines.push(`${format.padEnd(7)} ${String(row!.files).padStart(5)}  ${String(row!.position).padStart(13)}  ${String(row!.position_unclearable).padStart(20)}`);
  }
  for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
  return lines.join('\n');
}

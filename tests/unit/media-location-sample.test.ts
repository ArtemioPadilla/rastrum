import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { add, findingOf, formatOf, render, type Tally } from '../../scripts/lib/media-location-sample';

const ROOT = join(__dirname, '../..');
const fixture = (name: string) => new Uint8Array(readFileSync(join(ROOT, 'tests/fixtures/media-location', name)));

describe('media-location-sample', () => {
  it('names each format by its bytes', () => {
    const want: Record<string, string> = {
      'gps-xmp.jpg': 'jpeg', 'gps.png': 'png', 'gps.webp': 'webp', 'gps.heic': 'heic',
      'gps.avif': 'avif', 'gps.mp4': 'mp4', 'gps.mov': 'mov', 'gps-xyz.mov': 'mov',
    };
    for (const [name, format] of Object.entries(want)) expect(formatOf(fixture(name)), name).toBe(format);
    expect(formatOf(new TextEncoder().encode('OggS\0\0\0\0\0\0\0\0\0\0\0\0'))).toBe('audio');
  });

  it('finds a position, an unclearable one, or none, without changing the file', async () => {
    const jpeg = fixture('gps-xmp.jpg');
    const copy = jpeg.slice();
    expect(await findingOf(new Blob([jpeg], { type: 'image/jpeg' }))).toBe('position');
    expect(jpeg).toEqual(copy);
    expect(await findingOf(new Blob([fixture('gps-im-raw.png')], { type: 'image/png' }))).toBe('position_unclearable');
    expect(await findingOf(new Blob([fixture('plain.jpg')], { type: 'image/jpeg' }))).toBe('none');
    expect(await findingOf(new Blob([fixture('gps.mov')], { type: 'video/quicktime' }))).toBe('position');
  });

  it('prints counts only', () => {
    const tally: Tally = {};
    add(tally, 'jpeg', 'position');
    add(tally, 'jpeg', 'none');
    add(tally, 'png', 'position_unclearable');
    const out = render(tally, { sampled: 3, fetch_failed: 0 });
    expect(out).toContain('jpeg        2              1                     0');
    expect(out).toContain('png         1              0                     1');
    expect(out).not.toMatch(/https?:|[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it('the script only reads', () => {
    const src = readFileSync(join(ROOT, 'scripts/media-location-sample.ts'), 'utf8');
    expect(src).not.toMatch(/method:\s*['"](POST|PUT|PATCH|DELETE)/i);
    expect(src).not.toMatch(/writeFile|console\.log\(url|stdout\.write\(url/);
  });
});

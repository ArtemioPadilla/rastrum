// Writes the small JPEGs with EXIF that tests/e2e/observe-photo-date-place.spec.ts
// and offline-shell.spec.ts drop into Observe. Run once: node scripts/make-exif-fixtures.mjs
import sharp from 'sharp';
import { mkdirSync } from 'node:fs';

const OUT = 'tests/e2e/fixtures/photos';
const MEXICO_CITY = { GPSLatitudeRef: 'N', GPSLatitude: '19/1 26/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '99/1 8/1 0/1' };
const OAXACA = { GPSLatitudeRef: 'N', GPSLatitude: '17/1 4/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '96/1 43/1 0/1' };

const photos = {
  // 3 December 2026, 07:15 in Mexico City (13:15 UTC), with its place.
  'old-gps.jpg': { date: '2026:12:03 07:15:00', offset: '-06:00', gps: MEXICO_CITY, colour: { r: 40, g: 120, b: 60 } },
  // Same moment, no place.
  'old-no-gps.jpg': { date: '2026:12:03 07:15:00', offset: '-06:00', gps: null, colour: { r: 120, g: 60, b: 40 } },
  // Another day and about 400 km away.
  'far-gps.jpg': { date: '2026:11:20 16:00:00', offset: '-06:00', gps: OAXACA, colour: { r: 40, g: 60, b: 120 } },
};

mkdirSync(OUT, { recursive: true });
for (const [name, p] of Object.entries(photos)) {
  await sharp({ create: { width: 64, height: 64, channels: 3, background: p.colour } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'Test', Model: 'Fixture' },
      IFD2: { DateTimeOriginal: p.date, OffsetTimeOriginal: p.offset },
      ...(p.gps ? { IFD3: p.gps } : {}),
    })
    .toFile(`${OUT}/${name}`);
}

import { describe, it, expect } from 'vitest';
import {
  exifDateToIso, exifPlace, photoMetaFromExif, combinePhotoMeta, askWhereTaken, observedAtFor, distanceM,
} from '../../src/lib/photo-meta';

const NOW = Date.parse('2026-12-23T12:00:00Z');

describe('exifDateToIso', () => {
  it('applies the offset the photo carries', () => {
    expect(exifDateToIso('2026:12:03 07:15:00', '-06:00', NOW)).toBe('2026-12-03T13:15:00.000Z');
    expect(exifDateToIso('2026:12:03 07:15:00', '+05:30', NOW)).toBe('2026-12-03T01:45:00.000Z');
    expect(exifDateToIso('2026:12:03 07:15:00', '+00:00', NOW)).toBe('2026-12-03T07:15:00.000Z');
  });

  it('reads a zone written in the date string itself (XMP), over the separate tag', () => {
    expect(exifDateToIso('2026-12-03T07:15:00-06:00', undefined, NOW)).toBe('2026-12-03T13:15:00.000Z');
    expect(exifDateToIso('2026-12-03T07:15:00.123Z', '-06:00', NOW)).toBe('2026-12-03T07:15:00.000Z');
  });

  it("without an offset, reads the time in the device's time zone", () => {
    const mexicoCity = (y: number, mo: number, d: number, h: number, mi: number, s: number) =>
      Date.UTC(y, mo - 1, d, h + 6, mi, s);
    expect(exifDateToIso('2026:12:03 07:15:00', undefined, NOW, mexicoCity)).toBe('2026-12-03T13:15:00.000Z');
    // The test runner is on UTC (vitest.config.ts), so the default reads it as UTC.
    expect(exifDateToIso('2026:12:03 07:15:00', null, NOW)).toBe('2026-12-03T07:15:00.000Z');
  });

  it('ignores a date in the future or before 1970', () => {
    expect(exifDateToIso('2027:01:01 00:00:00', '+00:00', NOW)).toBeNull();
    expect(exifDateToIso('1969:12:31 23:59:59', '+00:00', NOW)).toBeNull();
    expect(exifDateToIso('1970:01:01 00:00:00', '+00:00', NOW)).toBe('1970-01-01T00:00:00.000Z');
    // A few minutes ahead is clock skew, not the future.
    expect(exifDateToIso('2026:12:23 12:05:00', '+00:00', NOW)).toBe('2026-12-23T12:05:00.000Z');
  });

  it('ignores what is not a date', () => {
    for (const raw of ['', '0000:00:00 00:00:00', 'yesterday', '2026:13:01 00:00:00', 42, null, undefined]) {
      expect(exifDateToIso(raw, null, NOW), String(raw)).toBeNull();
    }
  });
});

describe('exifPlace', () => {
  it('reads latitude and longitude with the accuracy EXIF GPS is given', () => {
    expect(exifPlace({ latitude: 19.43, longitude: -99.13, GPSAltitude: 2240 }))
      .toEqual({ lat: 19.43, lng: -99.13, accuracyM: 15, altitudeM: 2240 });
  });

  it('refuses (0,0) but keeps the equator and the prime meridian', () => {
    expect(exifPlace({ latitude: 0, longitude: 0 })).toBeNull();
    expect(exifPlace({ latitude: 0, longitude: -78.5 })).toMatchObject({ lat: 0, lng: -78.5 });
    expect(exifPlace({ latitude: 51.5, longitude: 0 })).toMatchObject({ lat: 51.5, lng: 0 });
  });

  it('refuses what is missing or out of range', () => {
    expect(exifPlace({ latitude: 19.43 })).toBeNull();
    expect(exifPlace({ latitude: 91, longitude: 0.5 })).toBeNull();
    expect(exifPlace({ latitude: 10, longitude: 181 })).toBeNull();
    expect(exifPlace({ latitude: Number.NaN, longitude: 3 })).toBeNull();
  });
});

describe('photoMetaFromExif', () => {
  it('takes DateTimeOriginal with its offset, else CreateDate', () => {
    expect(photoMetaFromExif({ DateTimeOriginal: '2026:12:03 07:15:00', OffsetTimeOriginal: '-06:00' }, NOW).takenAt)
      .toBe('2026-12-03T13:15:00.000Z');
    expect(photoMetaFromExif({ CreateDate: '2026:12:04 08:00:00', OffsetTimeDigitized: '-06:00' }, NOW).takenAt)
      .toBe('2026-12-04T14:00:00.000Z');
    expect(photoMetaFromExif(undefined, NOW)).toEqual({ takenAt: null, place: null });
  });
});

describe('combinePhotoMeta', () => {
  const near = { lat: 19.43, lng: -99.13, accuracyM: 15, altitudeM: null };
  const far = { lat: 20.67, lng: -103.35, accuracyM: 15, altitudeM: null };

  it('the first photo with a date and the first with a place decide', () => {
    const c = combinePhotoMeta([
      { takenAt: null, place: null },
      { takenAt: '2026-12-03T13:15:00.000Z', place: null },
      { takenAt: '2026-12-03T14:00:00.000Z', place: near },
    ]);
    expect(c).toEqual({ takenAt: '2026-12-03T13:15:00.000Z', place: near, datesDiffer: false, placesDiffer: false });
  });

  it('says when two photos are more than a day or 1 km apart', () => {
    const c = combinePhotoMeta([
      { takenAt: '2026-12-03T13:15:00.000Z', place: near },
      { takenAt: '2026-12-05T13:15:00.000Z', place: far },
    ]);
    expect(c.datesDiffer).toBe(true);
    expect(c.placesDiffer).toBe(true);
    expect(c.takenAt).toBe('2026-12-03T13:15:00.000Z');
    expect(c.place).toBe(near);
  });

  it('a few hundred metres and a few hours apart are the same visit', () => {
    const c = combinePhotoMeta([
      { takenAt: '2026-12-03T13:15:00.000Z', place: near },
      { takenAt: '2026-12-03T20:15:00.000Z', place: { ...near, lat: near.lat + 0.004 } },
    ]);
    expect(c.datesDiffer).toBe(false);
    expect(c.placesDiffer).toBe(false);
    expect(distanceM(near, far)).toBeGreaterThan(400_000);
  });

  it('two photos about 2 km apart are flagged, 25 hours apart too', () => {
    const c = combinePhotoMeta([
      { takenAt: '2026-12-03T13:15:00.000Z', place: near },
      { takenAt: '2026-12-04T14:15:00.000Z', place: { ...near, lat: near.lat + 0.018 } },
    ]);
    expect(c.placesDiffer).toBe(true);
    expect(c.datesDiffer).toBe(true);
  });
});

describe('askWhereTaken', () => {
  const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
  it('asks for a photo more than an hour old with no place', () => {
    expect(askWhereTaken({ takenAt: at(2 * 3600_000), place: null }, NOW)).toBe(true);
  });
  it('does not ask for a photo just taken, one with a place, or one with no date', () => {
    expect(askWhereTaken({ takenAt: at(5 * 60_000), place: null }, NOW)).toBe(false);
    expect(askWhereTaken({ takenAt: at(48 * 3600_000), place: { lat: 1, lng: 1, accuracyM: 15, altitudeM: null } }, NOW)).toBe(false);
    expect(askWhereTaken({ takenAt: null, place: null }, NOW)).toBe(false);
  });
});

describe('observedAtFor', () => {
  it('uses the observed date when there is one, else when it was saved', () => {
    expect(observedAtFor({ observedAt: '2026-11-03T13:15:00.000Z', createdAt: '2026-12-01T15:00:00.000Z' })).toBe('2026-11-03T13:15:00.000Z');
    expect(observedAtFor({ createdAt: '2026-12-01T15:00:00.000Z' })).toBe('2026-12-01T15:00:00.000Z');
    expect(observedAtFor({ observedAt: null, createdAt: '2026-12-01T15:00:00.000Z' })).toBe('2026-12-01T15:00:00.000Z');
  });
});

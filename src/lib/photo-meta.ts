/**
 * When and where a photo was taken, from its own EXIF, and what Observe
 * does with it. Pure: no DOM, no exifr (src/lib/photo-meta-read.ts reads
 * the file). Values never go to a log.
 */

export interface PhotoPlace {
  lat: number;
  lng: number;
  accuracyM: number;
  altitudeM: number | null;
}

export interface PhotoMeta {
  /** ISO 8601 UTC, or null when the photo carries no usable date. */
  takenAt: string | null;
  place: PhotoPlace | null;
}

/** EXIF GPS has no accuracy of its own; the value the old form used. */
export const EXIF_ACCURACY_M = 15;
/** A photo older than this, with no place, gets the "was it here?" question. */
export const FRESH_PHOTO_MS = 60 * 60 * 1000;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
const EARLIEST = Date.UTC(1970, 0, 1);

function pickNumber(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  return null;
}

/**
 * "2026:12:03 07:15:00" (EXIF) with an optional "+HH:MM" / "-HH:MM" offset
 * → ISO UTC. Without an offset the time is the device's local time
 * (`localToEpoch`, the browser's own time zone by default). A date in the
 * future (beyond a few minutes of clock skew) or before 1970 is ignored.
 */
export function exifDateToIso(
  raw: unknown,
  offset: unknown,
  now: number = Date.now(),
  localToEpoch: (y: number, mo: number, d: number, h: number, mi: number, s: number) => number =
    (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime(),
): string | null {
  let epoch: number | null = null;
  if (raw instanceof Date) {
    epoch = raw.getTime();
  } else if (typeof raw === 'string') {
    // A zone written in the string itself (XMP dates) wins over the separate tag.
    const m = raw.trim().match(/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?/);
    if (!m) return null;
    const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
    const zone = m[7] ?? (typeof offset === 'string' ? offset.trim() : '');
    const off = zone === 'Z' ? ['Z', '+', '00', '00'] : zone.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (off) {
      const sign = off[1] === '-' ? -1 : 1;
      const minutes = sign * (Number(off[2]) * 60 + Number(off[3]));
      epoch = Date.UTC(y, mo - 1, d, h, mi, s) - minutes * 60_000;
    } else {
      epoch = localToEpoch(y, mo, d, h, mi, s);
    }
  }
  if (epoch == null || !Number.isFinite(epoch)) return null;
  if (epoch < EARLIEST || epoch > now + FUTURE_SLACK_MS) return null;
  return new Date(epoch).toISOString();
}

/** A usable place from EXIF GPS: finite, in range, and not (0,0). */
export function exifPlace(exif: Record<string, unknown>): PhotoPlace | null {
  const lat = pickNumber(exif.latitude, exif.Latitude, exif.GPSLatitude);
  const lng = pickNumber(exif.longitude, exif.Longitude, exif.GPSLongitude);
  if (lat == null || lng == null) return null;
  // (0,0) is what a stripped GPS block leaves; lat 0 alone is the equator.
  if (lat === 0 && lng === 0) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, accuracyM: EXIF_ACCURACY_M, altitudeM: pickNumber(exif.GPSAltitude, exif.altitude, exif.Altitude) };
}

/** Date and place from one photo's parsed EXIF (exifr, reviveValues: false). */
export function photoMetaFromExif(exif: Record<string, unknown> | null | undefined, now: number = Date.now()): PhotoMeta {
  if (!exif) return { takenAt: null, place: null };
  const takenAt =
    exifDateToIso(exif.DateTimeOriginal, exif.OffsetTimeOriginal, now) ??
    exifDateToIso(exif.CreateDate, exif.OffsetTimeDigitized ?? exif.OffsetTimeOriginal, now);
  return { takenAt, place: exifPlace(exif) };
}

/** Distance in metres between two points (haversine). */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface CombinedPhotoMeta extends PhotoMeta {
  /** Another photo was taken more than a day apart from the one used. */
  datesDiffer: boolean;
  /** Another photo was taken more than 1 km from the one used. */
  placesDiffer: boolean;
}

/** Several photos: the first with a date and the first with a place decide. */
export function combinePhotoMeta(list: ReadonlyArray<PhotoMeta>): CombinedPhotoMeta {
  const takenAt = list.find((m) => m.takenAt)?.takenAt ?? null;
  const place = list.find((m) => m.place)?.place ?? null;
  const t0 = takenAt ? Date.parse(takenAt) : NaN;
  const datesDiffer = list.some((m) => m.takenAt && Math.abs(Date.parse(m.takenAt) - t0) > 24 * 3600_000);
  const placesDiffer = !!place && list.some((m) => m.place && distanceM(m.place, place) > 1000);
  return { takenAt, place, datesDiffer, placesDiffer };
}

/**
 * Whether to ask "was it here?" instead of using the current position: the
 * photo has a date more than about an hour ago and no place of its own. A
 * photo just taken, or with no date at all, keeps the one-tap flow.
 */
export function askWhereTaken(meta: PhotoMeta, now: number = Date.now()): boolean {
  if (meta.place || !meta.takenAt) return false;
  return now - Date.parse(meta.takenAt) > FRESH_PHOTO_MS;
}

/** The date the observation records: what the person or the photo said, else when it was saved. */
export function observedAtFor(obs: { observedAt?: string | null; createdAt: string }): string {
  return obs.observedAt || obs.createdAt;
}

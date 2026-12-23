/**
 * A draft with no place waits on this device until the person says where it
 * was seen: nothing guesses it, and (0,0) is "no place", never a point.
 * The decisions are pure (and unit-tested); the Dexie writes are thin.
 */
import type { ObservationRecord } from './db';
import type { Observation } from './types';

type Loc = Observation['location'] | null | undefined;

/** Where the person adds a place to the draft `id`: the local observation page, its place step open. */
export function addPlaceHref(id: string, lang: 'en' | 'es'): string {
  const base = lang === 'es' ? '/es/perfil/observaciones/local/' : '/en/profile/observations/local/';
  return `${base}?id=${encodeURIComponent(id)}&place=1`;
}

/** A real point: finite, on the globe, and not the (0,0) a draft is saved with. */
export function hasPlace(loc: Loc): boolean {
  if (!loc) return false;
  const { lat, lng } = loc;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  return !(lat === 0 && lng === 0);
}

/**
 * What a row on this device still needs before it can upload:
 *  - 'photos': saved before its photos were read; reading them may give its
 *    place, so it is not asked for yet;
 *  - 'place': a draft with no place, its photos read; only the person can give one;
 *  - null: nothing from the person (pending, failed, synced, or a draft
 *    that the next sync promotes on its own).
 */
export function draftNeed(rec: Pick<ObservationRecord, 'sync_status' | 'data'>): 'place' | 'photos' | null {
  if (rec.sync_status !== 'draft') return null;
  if (rec.data?.observedAtPending) return 'photos';
  return hasPlace(rec.data?.location) ? null : 'place';
}

/** Why the place is missing, for the sentence the person reads. */
export function placeMissingReason(rec: Pick<ObservationRecord, 'data'>): 'no_fix' | 'photo_elsewhere' {
  return rec.data?.placeMissing === 'photo_elsewhere' ? 'photo_elsewhere' : 'no_fix';
}

export interface PlacePick { lat: number; lng: number; accuracyM?: number | null; source: 'gps' | 'map' | 'typed' }

const NUMBER = /^[-+]?\d+(\.\d+)?$/;

function pointFrom(parts: string[]): { lat: number; lng: number } | null {
  if (parts.length !== 2 || !parts.every((p) => NUMBER.test(p))) return null;
  const point = { lat: Number(parts[0]), lng: Number(parts[1]) };
  return hasPlace({ ...point, accuracyM: 0, altitudeM: null, capturedFrom: 'manual' }) ? point : null;
}

/**
 * A typed "lat, lng": the point, or null when it isn't one. Between the two
 * numbers a comma, semicolon or space; with a semicolon or space between
 * them, a comma inside a number is its decimal point ("17,06 -96,72").
 */
export function parseTypedPlace(text: string): { lat: number; lng: number } | null {
  const t = text.trim();
  return pointFrom(t.split(/\s*[,;]\s*|\s+/).filter(Boolean))
    ?? pointFrom(t.split(/\s*;\s*|\s+/).filter(Boolean).map((p) => p.replace(',', '.')));
}

/**
 * The row with the person's place: it leaves the drafts for the outbox
 * ('pending'). A row still waiting for its photos keeps that wait; the
 * place it now has is the person's, which the photos never replace.
 * Throws on a point that isn't one.
 */
export function withPlace<R extends Pick<ObservationRecord, 'sync_status' | 'data' | 'updated_at'>>(rec: R, pick: PlacePick, now: Date = new Date()): R {
  const location: Observation['location'] = {
    lat: pick.lat,
    lng: pick.lng,
    accuracyM: pick.source === 'gps' && pick.accuracyM != null && Number.isFinite(pick.accuracyM) ? Math.round(pick.accuracyM) : 50,
    altitudeM: null,
    capturedFrom: pick.source === 'gps' ? 'gps' : 'manual',
  };
  if (!hasPlace(location)) throw new RangeError('not a place');
  // The person's point: the photos' reader never swaps it for theirs or for "no place".
  const data: Observation = { ...rec.data, location, syncStatus: 'pending', placeFromPerson: true };
  delete data.placeMissing;
  return { ...rec, data, sync_status: 'pending', sync_error: undefined, updated_at: now.toISOString() };
}

/** Writes the person's place to the stored row; returns the row as saved, or null if it is gone or no longer needs one. */
export async function addPlace(id: string, pick: PlacePick): Promise<ObservationRecord | null> {
  const { getDB } = await import('./db');
  const db = getDB();
  let out: ObservationRecord | null = null;
  await db.transaction('rw', db.observations, async () => {
    const cur = await db.observations.get(id);
    // Only a draft still without a place takes it (its photos read or not:
    // the person may give it while the reader cannot load). Another tab may
    // have given one and uploaded it meanwhile; that row must not go out again.
    if (!cur || cur.sync_status !== 'draft' || hasPlace(cur.data?.location)) return;
    out = withPlace(cur, pick);
    await db.observations.put(out);
  });
  return out;
}

/** Rows of `uid` (and guest rows) that wait for a place, and those that only wait to upload. */
export function splitNotUploaded(rows: ReadonlyArray<Pick<ObservationRecord, 'sync_status' | 'data'>>): { needsPlace: number; waiting: number } {
  let needsPlace = 0;
  let waiting = 0;
  for (const r of rows) {
    if (draftNeed(r) === 'place') needsPlace++;
    else waiting++;
  }
  return { needsPlace, waiting };
}

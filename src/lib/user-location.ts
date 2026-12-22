/**
 * The reader's location for "near me" filters (Explore → Recent, home
 * Nearby). It stays in sessionStorage for 5 minutes and is never put in a
 * URL or sent to the server by these filters.
 */
import { parseLocationToGeoJSON } from './geo';

export const USER_LOCATION_KEY = 'rastrum.user_location';
export const USER_LOCATION_TTL_MS = 5 * 60 * 1000;

export interface LatLng { lat: number; lng: number }

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** Great-circle distance in km between two WGS84 points. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// `store` defaults inside the try: reading sessionStorage itself throws
// when the browser blocks site storage.
export function getCachedUserLocation(store?: Store, now = Date.now()): LatLng | null {
  try {
    const raw = (store ?? sessionStorage).getItem(USER_LOCATION_KEY);
    if (!raw) return null;
    const loc = JSON.parse(raw) as { lat: number; lng: number; ts: number };
    if (now - loc.ts > USER_LOCATION_TTL_MS) return null;
    return { lat: loc.lat, lng: loc.lng };
  } catch {
    return null;
  }
}

export function setCachedUserLocation(lat: number, lng: number, store?: Store, now = Date.now()): void {
  try {
    (store ?? sessionStorage).setItem(USER_LOCATION_KEY, JSON.stringify({ lat, lng, ts: now }));
  } catch { /* quota exceeded or storage blocked */ }
}

/** An observation's public point (`location_public`, obscured for sensitive species). */
export function publicPoint(locationPublic: unknown): LatLng | null {
  const p = parseLocationToGeoJSON(locationPublic);
  return p ? { lat: p.coordinates[1], lng: p.coordinates[0] } : null;
}

/**
 * Rows within `km` of the reader, judged only by the public point each
 * row's reader may see. A row with no public point cannot be shown to be
 * near, so it is left out. No reader location or no radius: all rows.
 */
export function withinKm<T>(
  rows: T[],
  reader: LatLng | null,
  km: number | null,
  pointOf: (row: T) => LatLng | null,
): T[] {
  if (km === null || !reader) return rows;
  return rows.filter((r) => {
    const p = pointOf(r);
    return p !== null && haversineKm(reader.lat, reader.lng, p.lat, p.lng) <= km;
  });
}

/** Radius choices of Explore → Recent's distance filter; null is "All". */
export const DISTANCE_RADII = [null, 5, 10, 25, 50] as const;

export function distanceLabel(km: number | null, labelAll: string, labelKm: string): string {
  return km === null ? labelAll : labelKm.replace('{{km}}', String(km));
}

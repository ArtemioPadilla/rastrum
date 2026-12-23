/**
 * Pure helpers for the map picker. Kept outside the Astro component so
 * Vitest can test them.
 */

/** Default starting view for the map picker when no GPS fix exists. */
export const MEXICO_DEFAULT_CENTER = { lat: 19.4, lng: -99.1, zoom: 5 } as const;

/**
 * Validate a (lat, lng) pair before pushing it into the location state.
 * Mirrors the finite-coords guard in the form's submit path.
 */
export function isValidLatLng(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90) return false;
  if (lng < -180 || lng > 180) return false;
  return true;
}

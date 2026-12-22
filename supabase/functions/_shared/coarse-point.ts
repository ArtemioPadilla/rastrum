/**
 * The point an outside service gets: on a 0.2 degree grid (about 22 km), the
 * coarsest grid Rastrum uses for species at risk, whatever the observation's
 * own privacy level is or will become once its ID lands.
 */
const CELL = 0.2;
const round = (v: number) => Math.round(Math.round(v / CELL) * CELL * 100) / 100 || 0;

export function coarsePoint(point: { lat: number; lng: number }): { lat: number; lng: number } {
  return { lat: round(point.lat), lng: round(point.lng) };
}

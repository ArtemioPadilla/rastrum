/**
 * An API client's choice of public precision for a new observation:
 * 'approx' (the public point is snapped to a ~1 km grid) or 'exact'.
 * Undefined leaves the observer's profile default to the database
 * (observation_location_privacy).
 */
export type LocationPrecision = 'approx' | 'exact';

/** The obscure_level_requested value to write, undefined for none, or an error. */
export function requestedLevelFor(value: unknown): { level?: '1km' | 'none'; error?: string } {
  if (value === undefined || value === null) return {};
  if (value === 'approx') return { level: '1km' };
  if (value === 'exact') return { level: 'none' };
  return { error: "location_precision must be 'approx' or 'exact'" };
}

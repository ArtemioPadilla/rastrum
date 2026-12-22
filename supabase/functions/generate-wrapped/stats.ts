/**
 * The year's numbers for Rastrum Wrapped, computed from the observations the
 * handler reads. No imports, so vitest and Deno both load the real code.
 */

export const WRAPPED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Bump when the payload's meaning changes: older cached payloads are rebuilt.
 * 3: the year and the peak hour are in the person's timezone (2 used UTC).
 */
export const WRAPPED_PAYLOAD_VERSION = 3;
/** Used when the person has set no timezone, or one this runtime does not know. */
export const DEFAULT_WRAPPED_TZ = 'America/Mexico_City';

export interface WrappedTaxon {
  common_name_es: string | null;
  common_name_en: string | null;
  nom059_status?: string | null;
}

export interface WrappedMedia {
  url: string;
  thumbnail_url: string | null;
  is_primary: boolean;
  media_type: string;
  deleted_at: string | null;
}

export interface WrappedObservation {
  id: string;
  observed_at: string;
  habitat: string | null;
  media?: WrappedMedia[] | null;
  identifications?: Array<{ scientific_name: string; is_primary: boolean; taxa: WrappedTaxon | null }> | null;
  reactions?: Array<{ count: number }> | null;
}

export interface WrappedStats {
  total_species: number;
  top_species: Array<{ scientific_name: string; common_name_es: string | null; common_name_en: string | null; count: number; thumbnail_url: string | null }>;
  habitats: Array<{ habitat: string; count: number }>;
  first_obs_date: string | null;
  last_obs_date: string | null;
  top_photo_url: string | null;
  top_photo_obs_id: string | null;
  threatened_species_count: number;
  peak_hour: number | null;
}

export function wrappedTimeZone(tz: string | null | undefined): string {
  if (!tz) return DEFAULT_WRAPPED_TZ;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_WRAPPED_TZ;
  }
}

function localParts(tz: string, at: Date): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour, mi: parts.minute, s: parts.second };
}

/** The hour of the day (0-23) at `iso` in `tz`. */
export function localHour(tz: string, iso: string): number {
  return localParts(tz, new Date(iso)).h;
}

function offsetMs(tz: string, at: Date): number {
  const p = localParts(tz, at);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant of local midnight on 1 January of `year` in `tz`. */
function newYearUtc(year: number, tz: string): Date {
  const utcMidnight = Date.UTC(year, 0, 1);
  return new Date(utcMidnight - offsetMs(tz, new Date(utcMidnight)));
}

/** The person's year: from local midnight on 1 January to the next one (end exclusive). */
export function wrappedYearBounds(year: number, tz: string): { start: string; end: string } {
  return { start: newYearUtc(year, tz).toISOString(), end: newYearUtc(year + 1, tz).toISOString() };
}

/** A cached payload is served only while fresh and of the current version. */
export function isWrappedCacheFresh(
  cached: { generated_at: string; payload: { version?: unknown } | null },
  now: number = Date.now(),
): boolean {
  return cached.payload?.version === WRAPPED_PAYLOAD_VERSION
    && now - new Date(cached.generated_at).getTime() < WRAPPED_CACHE_TTL_MS;
}

/** The observation's photos still shown, primary first. */
function livePhotos(obs: WrappedObservation): WrappedMedia[] {
  const photos = (obs.media ?? []).filter((m) => m.media_type === 'photo' && !m.deleted_at && m.url);
  return [...photos.filter((m) => m.is_primary), ...photos.filter((m) => !m.is_primary)];
}

/**
 * `observations` must be ordered by observed_at ascending, as the handler
 * reads them. The peak hour is the hour of the day in `tz`.
 */
export function aggregateWrapped(observations: readonly WrappedObservation[], tz: string): WrappedStats {
  const species = new Map<string, { common_name_es: string | null; common_name_en: string | null; thumbnail_url: string | null; count: number }>();
  const threatened = new Set<string>();
  const habitatCounts = new Map<string, number>();
  const hourBuckets = new Array<number>(24).fill(0);
  let topPhotoUrl: string | null = null;
  let topPhotoObsId: string | null = null;
  let topReactionCount = 0;

  for (const obs of observations) {
    hourBuckets[localHour(tz, obs.observed_at)]++;
    if (obs.habitat) habitatCounts.set(obs.habitat, (habitatCounts.get(obs.habitat) ?? 0) + 1);

    const idents = obs.identifications ?? [];
    for (const ident of idents) {
      if (ident.scientific_name && ident.taxa?.nom059_status) threatened.add(ident.scientific_name);
    }
    const primary = idents.find((i) => i.is_primary);
    if (primary?.scientific_name) {
      const entry = species.get(primary.scientific_name) ?? {
        common_name_es: primary.taxa?.common_name_es ?? null,
        common_name_en: primary.taxa?.common_name_en ?? null,
        thumbnail_url: null,
        count: 0,
      };
      entry.count++;
      // The species' picture is this person's own earliest photo of it.
      if (!entry.thumbnail_url) {
        const photo = livePhotos(obs)[0];
        entry.thumbnail_url = photo ? (photo.thumbnail_url ?? photo.url) : null;
      }
      species.set(primary.scientific_name, entry);
    }

    // The top photo is the most-reacted observation that still has a photo.
    const reactionCount = (obs.reactions ?? []).reduce((sum, r) => sum + r.count, 0);
    const photo = livePhotos(obs)[0];
    if (photo && reactionCount > topReactionCount) {
      topReactionCount = reactionCount;
      topPhotoObsId = obs.id;
      topPhotoUrl = photo.url;
    }
  }

  const top_species = [...species.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([scientific_name, v]) => ({ scientific_name, ...v }));
  const habitats = [...habitatCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([habitat, count]) => ({ habitat, count }));

  return {
    total_species: species.size,
    top_species,
    habitats,
    first_obs_date: observations[0]?.observed_at ?? null,
    last_obs_date: observations[observations.length - 1]?.observed_at ?? null,
    top_photo_url: topPhotoUrl,
    top_photo_obs_id: topPhotoObsId,
    // Counts species seen this year that carry a NOM-059 status on any identification.
    threatened_species_count: [...species.keys()].filter((s) => threatened.has(s)).length,
    peak_hour: observations.length > 0 ? hourBuckets.indexOf(Math.max(...hourBuckets)) : null,
  };
}

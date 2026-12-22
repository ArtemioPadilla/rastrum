/**
 * The year's numbers for Rastrum Wrapped, computed from the observations the
 * handler reads. No imports, so vitest and Deno both load the real code.
 */

export const WRAPPED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface WrappedTaxon {
  common_name_es: string | null;
  common_name_en: string | null;
  thumbnail_url: string | null;
  nom059_status?: string | null;
}

export interface WrappedObservation {
  id: string;
  observed_at: string;
  habitat: string | null;
  photos?: Array<{ photo_url: string; is_primary: boolean }> | null;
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

export function isWrappedCacheFresh(generatedAt: string, now: number = Date.now()): boolean {
  return now - new Date(generatedAt).getTime() < WRAPPED_CACHE_TTL_MS;
}

/** `observations` must be ordered by observed_at ascending, as the handler reads them. */
export function aggregateWrapped(observations: readonly WrappedObservation[]): WrappedStats {
  const species = new Map<string, { common_name_es: string | null; common_name_en: string | null; thumbnail_url: string | null; count: number }>();
  const threatened = new Set<string>();
  const habitatCounts = new Map<string, number>();
  const hourBuckets = new Array<number>(24).fill(0);
  let topPhotoUrl: string | null = null;
  let topPhotoObsId: string | null = null;
  let topReactionCount = 0;

  for (const obs of observations) {
    hourBuckets[new Date(obs.observed_at).getUTCHours()]++;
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
        thumbnail_url: primary.taxa?.thumbnail_url ?? null,
        count: 0,
      };
      entry.count++;
      species.set(primary.scientific_name, entry);
    }

    const reactionCount = (obs.reactions ?? []).reduce((sum, r) => sum + r.count, 0);
    if (reactionCount > topReactionCount) {
      topReactionCount = reactionCount;
      topPhotoObsId = obs.id;
      const photos = obs.photos ?? [];
      topPhotoUrl = photos.find((p) => p.is_primary)?.photo_url ?? photos[0]?.photo_url ?? null;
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

// IUCN Red List category of a GBIF usage, as GBIF publishes it
// (GET /v1/species/{key}/iucnRedListCategory: 200 with a category, 204 when
// the usage has none). Category data: IUCN Red List of Threatened Species,
// served by GBIF; see docs/runbooks/sensitive-species.md for attribution.

export type IUCNCategory = 'LC' | 'NT' | 'VU' | 'EN' | 'CR' | 'EW' | 'EX' | 'DD' | 'NE';

export const IUCN_CATEGORY_MAP: Record<string, IUCNCategory> = {
  LEAST_CONCERN:         'LC',
  NEAR_THREATENED:       'NT',
  VULNERABLE:            'VU',
  ENDANGERED:            'EN',
  CRITICALLY_ENDANGERED: 'CR',
  EXTINCT_IN_THE_WILD:   'EW',
  EXTINCT:               'EX',
  DATA_DEFICIENT:        'DD',
  NOT_EVALUATED:         'NE',
};

/** The category in a GBIF iucnRedListCategory body, or null when it has none we know. */
export function parseIucnCategory(json: unknown): IUCNCategory | null {
  if (!json || typeof json !== 'object') return null;
  const cat = (json as Record<string, unknown>).category;
  return typeof cat === 'string' ? IUCN_CATEGORY_MAP[cat] ?? null : null;
}

/**
 * The usage's category, or null when GBIF has none for it. Throws when
 * GBIF does not answer with 200 or 204, so a caller keeps what it stored
 * instead of erasing it on a network error.
 */
export async function fetchIucnCategory(
  gbifKey: number,
  fetchFn: typeof fetch = fetch,
): Promise<IUCNCategory | null> {
  const res = await fetchFn(
    `https://api.gbif.org/v1/species/${gbifKey}/iucnRedListCategory`,
    { headers: { 'User-Agent': 'Rastrum/1.0 (conservation ETL; https://rastrum.org)' } },
  );
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`GBIF HTTP ${res.status}`);
  return parseIucnCategory(await res.json());
}

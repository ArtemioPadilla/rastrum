/**
 * Explore → Map filter bar (#670): the URL state ExploreMapView.astro
 * reads and writes, and the predicate ExploreMap.astro applies to each map
 * point together with the time slider's month.
 */

export interface ExploreFilters {
  taxon: string;
  /** YYYY-MM-DD, inclusive; '' for none. */
  dateFrom: string;
  /** YYYY-MM-DD, inclusive; '' for none. */
  dateTo: string;
  observer: string;
}

export const EMPTY_EXPLORE_FILTERS: ExploreFilters = { taxon: '', dateFrom: '', dateTo: '', observer: '' };

const KEYS = ['taxon', 'dateFrom', 'dateTo', 'observer'] as const;

export function filtersFromParams(p: URLSearchParams): ExploreFilters {
  return {
    taxon: p.get('taxon') ?? '',
    dateFrom: p.get('dateFrom') ?? '',
    dateTo: p.get('dateTo') ?? '',
    observer: p.get('observer') ?? '',
  };
}

/** Writes the filters into `url`'s query, removing the empty ones. */
export function writeFiltersToUrl(url: URL, f: ExploreFilters): void {
  for (const k of KEYS) {
    if (f[k]) url.searchParams.set(k, f[k]);
    else url.searchParams.delete(k);
  }
}

export function countActiveFilters(f: ExploreFilters): number {
  return KEYS.filter((k) => f[k]).length;
}

export interface MapPointProps {
  species?: string;
  /** The reader's local day of the observation, YYYY-MM-DD (as the popup shows it). */
  observed_on?: string | null;
  observed_month?: number | null;
  observer_handle?: string | null;
}

/** Whether a map point passes the filter bar and the slider's month (0-11, null for all). */
export function matchesExploreFilters(
  props: MapPointProps,
  f: ExploreFilters,
  activeMonth: number | null = null,
): boolean {
  if (activeMonth !== null && props.observed_month !== activeMonth) return false;

  const taxon = f.taxon.toLowerCase();
  if (taxon && !(props.species ?? '').toLowerCase().includes(taxon)) return false;

  if (f.dateFrom || f.dateTo) {
    const day = props.observed_on;
    if (!day) return false;
    if (f.dateFrom && day < f.dateFrom) return false;
    if (f.dateTo && day > f.dateTo) return false;
  }

  const observer = (f.observer.startsWith('@') ? f.observer.slice(1) : f.observer).toLowerCase();
  if (observer && !(props.observer_handle ?? '').toLowerCase().includes(observer)) return false;

  return true;
}

/** `d`'s day in the reader's time zone, YYYY-MM-DD: the day the date inputs mean. */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Pure helpers for walking a WDPA shapefile release.
 *
 * Since 2026 the release is one outer zip holding three stored inner zips
 * (`WDPA_<Mon><YYYY>_Public_shp_0.zip` … `_2.zip`). Each inner zip holds a
 * slice of the polygon layer (`…-polygons.{shp,shx,dbf,prj,cpg}`) and of the
 * point layer; the README in the archive says the three polygon slices must
 * be merged. The Dec2026 release also renamed `WDPAID` to `SITE_ID` and
 * added `SITE_TYPE` (`PA` or `OECM`).
 */

const PART_RE = /_shp_(\d+)\.zip$/;
const POLYGON_SHP_RE = /polygons\.shp$/i;
const SHAPEFILE_SIDECARS = ['shp', 'shx', 'dbf', 'prj', 'cpg'];

/** Inner part archives in an outer listing, in part order. */
export function partArchives(outerEntries: string[]): string[] {
  const parts = outerEntries
    .map((name) => ({ name, m: name.match(PART_RE) }))
    .filter((p): p is { name: string; m: RegExpMatchArray } => p.m !== null)
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]))
    .map((p) => p.name);
  if (parts.length === 0) {
    throw new Error(`No *_shp_N.zip parts in the archive. Entries: ${outerEntries.slice(0, 30).join(', ')}`);
  }
  const indexes = parts.map((p) => Number(p.match(PART_RE)![1]));
  indexes.forEach((n, i) => {
    if (n !== i) throw new Error(`Archive parts are not contiguous from _0: ${parts.join(', ')}`);
  });
  return parts;
}

/**
 * The files of the one polygon shapefile in a part (the .shp first), so
 * only those are extracted and the point layer stays zipped.
 */
export function polygonMembers(partEntries: string[]): string[] {
  const shp = partEntries.filter((e) => POLYGON_SHP_RE.test(e));
  if (shp.length !== 1) {
    throw new Error(`Expected one *polygons.shp in the part, found ${shp.length}: ${partEntries.join(', ')}`);
  }
  const base = shp[0].slice(0, -'.shp'.length);
  const members = SHAPEFILE_SIDECARS.map((ext) => `${base}.${ext}`).filter((m) => partEntries.includes(m));
  for (const required of ['shp', 'shx', 'dbf']) {
    if (!members.includes(`${base}.${required}`)) {
      throw new Error(`Polygon layer ${base} is missing its .${required}`);
    }
  }
  return members;
}

/**
 * OGR SQL prefilter on the country code. ISO3 holds a ';'-separated list for
 * transboundary sites ("MEX;GTM"), so this is a broad substring match; the
 * exact per-code check happens in classifySite. Codes are validated, not
 * escaped.
 */
export function countryWhere(countries: string[]): string {
  if (countries.length === 0) throw new Error('No countries to import');
  for (const c of countries) {
    if (!/^[A-Z]{3}$/.test(c)) throw new Error(`Not an ISO3 code: ${c}`);
  }
  return countries.map((c) => `ISO3 LIKE '%${c}%'`).join(' OR ');
}

/** The ISO3 codes of a site: "MEX; GTM" -> ["MEX", "GTM"]. */
export function iso3Codes(value: unknown): string[] {
  return String(value ?? '')
    .split(';')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
}

export interface SiteFields {
  id: string;
  name: string;
  /** The requested country the site belongs to (one of its ISO3 codes). */
  iso3: string;
  transboundary: boolean;
}

export type SkipReason = 'oecm' | 'other_country' | 'missing_fields';

/**
 * Decides whether a feature is imported for the requested countries.
 *
 * Only protected areas: an OECM (SITE_TYPE 'OECM', in the release since
 * Dec2026) is not a legally designated protected area, and places stores
 * these rows as protected_area ("inside an ANP" must be accurate).
 * A transboundary site is imported when any of its ISO3 codes is
 * requested; it is attributed to the first requested country it lists.
 * Reads SITE_ID (Dec2026 schema) or WDPAID (older releases).
 */
export function classifySite(
  props: Record<string, unknown>,
  countries: string[],
): { site: SiteFields } | { skip: SkipReason } {
  const siteType = String(props.SITE_TYPE ?? '').trim();
  if (siteType && siteType !== 'PA') return { skip: 'oecm' };
  const codes = iso3Codes(props.ISO3 ?? props.iso3);
  const iso3 = countries.find((c) => codes.includes(c));
  if (!iso3) return { skip: 'other_country' };
  const id = String(props.SITE_ID ?? props.WDPAID ?? props.wdpaid ?? '').trim();
  const name = String(props.NAME ?? props.name ?? '').trim();
  if (!id || !name) return { skip: 'missing_fields' };
  return { site: { id, name, iso3, transboundary: codes.length > 1 } };
}

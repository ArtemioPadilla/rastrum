// Pure helpers for the GBIF species snapshot (audit 2026-12-19 R2/R3).
// Used by scripts/seed-species.ts (writes src/data/species-mx.json) and by
// the static species pages, which read only the committed snapshot.

export type Lang = 'en' | 'es';

export interface VernacularPick {
  name: string;
  /** Checklist(s) GBIF attributes the name to, for the attribution line. */
  sources: string[];
}

export interface SpeciesEntry {
  key: number;
  slug: string;
  scientificName: string;
  authorship: string;
  rank: string;
  kingdom: string | null;
  phylum: string | null;
  class: string | null;
  order: string | null;
  family: string | null;
  genus: string | null;
  /** GBIF occurrence records for the snapshot country at retrieval time. */
  occurrences: number;
  vernacular: Record<Lang, VernacularPick | null>;
}

export interface SpeciesSnapshot {
  generatedAt: string;
  country: string;
  limit: number;
  source: {
    name: string;
    url: string;
    licence: string;
    licenceUrl: string;
    occurrenceQuery: string;
  };
  species: SpeciesEntry[];
}

export interface GbifVernacular {
  vernacularName?: string;
  language?: string;
  preferred?: boolean;
  source?: string;
  country?: string;
}

const GBIF_LANG: Record<Lang, string> = { en: 'eng', es: 'spa' };

/** URL-safe slug from a canonical scientific name: "Puma concolor" → "puma-concolor". */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Assigns unique slugs. The first species (in input order) keeps the plain
 * slug; later collisions get the GBIF key appended so slugs are stable as
 * long as the input order is (the seed passes occurrence-count order).
 */
export function assignSlugs<T extends { key: number; scientificName: string }>(
  items: T[],
): (T & { slug: string })[] {
  const seen = new Set<string>();
  return items.map((it) => {
    let slug = slugify(it.scientificName) || String(it.key);
    if (seen.has(slug)) slug = `${slug}-${it.key}`;
    seen.add(slug);
    return { ...it, slug };
  });
}

/**
 * Picks one common name per language from GBIF's vernacular list.
 * Names are grouped case-insensitively; a group scores one point per
 * distinct checklist, +2 when any checklist marks it preferred, and +1
 * when it is attributed to the snapshot country. Ties keep GBIF order.
 */
export function pickVernacular(
  rows: GbifVernacular[],
  lang: Lang,
  country = 'MX',
): VernacularPick | null {
  const code = GBIF_LANG[lang];
  const groups = new Map<string, { name: string; sources: Set<string>; preferred: boolean; local: boolean; order: number }>();
  rows.forEach((r, i) => {
    if (r.language !== code) return;
    const name = (r.vernacularName ?? '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 80) return;
    const k = name.toLocaleLowerCase();
    const g = groups.get(k) ?? { name, sources: new Set<string>(), preferred: false, local: false, order: i };
    if (r.source) g.sources.add(r.source);
    if (r.preferred) g.preferred = true;
    if (r.country === country) g.local = true;
    groups.set(k, g);
  });
  let best: { name: string; sources: Set<string>; score: number; order: number } | null = null;
  for (const g of groups.values()) {
    const score = Math.max(g.sources.size, 1) + (g.preferred ? 2 : 0) + (g.local ? 1 : 0);
    if (!best || score > best.score || (score === best.score && g.order < best.order)) {
      best = { name: g.name, sources: g.sources, score, order: g.order };
    }
  }
  if (!best) return null;
  const name = best.name.charAt(0).toLocaleUpperCase() + best.name.slice(1);
  return { name, sources: [...best.sources].sort() };
}

/** A page is indexable in a locale only when it has a common name there (thin-content guard). */
export function isIndexable(entry: Pick<SpeciesEntry, 'vernacular'>, lang: Lang): boolean {
  return entry.vernacular[lang] !== null;
}

export const SPECIES_ROUTE: Record<Lang, string> = { en: '/en/species/', es: '/es/especies/' };

export function speciesPath(lang: Lang, slug: string): string {
  return `${SPECIES_ROUTE[lang]}${slug}/`;
}

/** Paths of species pages that render noindex, for the sitemap filter. */
export function noindexSpeciesPaths(snapshot: Pick<SpeciesSnapshot, 'species'>): Set<string> {
  const out = new Set<string>();
  for (const s of snapshot.species) {
    for (const lang of ['en', 'es'] as const) {
      if (!isIndexable(s, lang)) out.add(speciesPath(lang, s.slug));
    }
  }
  return out;
}

const SITEMAP_LOCALE: Record<Lang, string> = { en: 'en-US', es: 'es-MX' };

/**
 * Every species page path (index included) mapped to its sitemap hreflang
 * set. A locale joins the set only when its page is indexable, so the
 * sitemap never points hreflang at a noindex page.
 */
export function speciesPairs(
  snapshot: Pick<SpeciesSnapshot, 'species'>,
): Map<string, { lang: string; path: string }[]> {
  const out = new Map<string, { lang: string; path: string }[]>();
  const add = (paths: Record<Lang, string>, langs: Lang[]) => {
    const links = langs.map((l) => ({ lang: SITEMAP_LOCALE[l], path: paths[l] }));
    for (const l of ['en', 'es'] as const) out.set(paths[l], links);
  };
  add(SPECIES_ROUTE, ['en', 'es']);
  for (const s of snapshot.species) {
    const langs = (['en', 'es'] as const).filter((l) => isIndexable(s, l));
    add({ en: speciesPath('en', s.slug), es: speciesPath('es', s.slug) }, langs);
  }
  return out;
}

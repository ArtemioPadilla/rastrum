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
  /** iNaturalist taxon id, kept so a refresh can ask for names in batches. */
  inatId?: number | null;
  /** Other Spanish names, shown after the one used in the snapshot country. */
  otherNamesEs?: string[];
  /** Category in NOM-059-SEMARNAT-2010 (2019 list), when the whole species is listed. */
  nom059?: Nom059Category | null;
}

export type Nom059Category = 'E' | 'P' | 'A' | 'Pr';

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

/**
 * Words that keep their capital inside a Spanish common name. Checklists
 * write bird names in Title Case; Spanish sentence case lowers every other
 * word. Add a name here when a refresh brings a new person or place.
 */
const PROPER_NOUNS = new Set([
  'Alaska', 'Altamira', 'América', 'Arizona', 'Atlántico', 'Audubon', 'Baja', 'Balsas', 'Baltimore', 'Bell',
  'Blas', 'Bonaparte', 'Botta', 'Botteri', 'Brandt', 'Brewer', 'Cabo', 'California', 'Caribe', 'Carolina',
  'Caspio', 'Cassin', 'Chiapas', 'Clark', 'Coues', 'Cozumel', 'Delaware', 'Diogenes', 'Durango', 'Eloísa',
  'Florida', 'Forster', 'Franklin', 'Frantzius', 'Gambel', 'Golfo', 'Guatemala', 'Hammond', 'Hermes',
  'Jalisco', 'José', 'Julia', 'Laysan', 'Lilian', 'Lincoln', 'Madre', 'Malinche', 'María', 'Maza', 'Mazatlán',
  'Merriam', 'México', 'Misisipi', 'Mississippi', 'Moctezuma', 'Monterrey', 'Nelson', 'Nutting', 'Oaxaca',
  'Pacífico', 'Panamá', 'Popocatépetl', 'Ridgway', 'San', 'Sandwich', 'Sclater', 'Sierra', 'Sinaloa', 'Sonora',
  'Stauffer', 'Swainson', 'Tamaulipas', 'Tlalpan', 'Tolmie', 'Townsend', 'Vaux', 'Veracruz', 'Virginia',
  'Wagler', 'Wilson', 'Xantus', 'Yarrow', 'Yucatán',
]);

/**
 * "Calandria Dorso Negro Mayor" → "Calandria dorso negro mayor". Proper nouns
 * from the list keep their capital; with `trustCase`, so does everything in a
 * name that is already in sentence case ("Sapo gigante de Veracruz").
 */
export function tidySpanishName(raw: string, trustCase = false): string {
  const words = raw.replace(/\u00ad/g, '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim().split(/\s+/);
  const sentenceCase = trustCase && words.slice(1).some((w) => w.length > 3 && w === w.toLocaleLowerCase('es'));
  const out = words.map((w) => (sentenceCase ? w : w.split('-')
    .map((p) => (PROPER_NOUNS.has(p) ? p : p.toLocaleLowerCase('es'))).join('-'))).join(' ');
  return out.charAt(0).toLocaleUpperCase('es') + out.slice(1);
}

/** Same name apart from accents, hyphens, spacing, case or a plural. */
export function sameSpanishName(a: string, b: string): boolean {
  const fold = (n: string) => n.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .split(/[^a-z]+/).map((w) => w.replace(/s$/, '')).join('');
  return fold(a) === fold(b);
}

export interface InatTaxon { id: number; name: string; is_active?: boolean; matched_term?: string; preferred_common_name?: string }

/**
 * The one active taxon a name search points to: same name, or an older name
 * of it that keeps the epithet (Bubulcus ibis → Ardea ibis). Null when unsure.
 */
export function matchInatTaxon(scientificName: string, results: InatTaxon[]): InatTaxon | null {
  const epithet = (n: string) => (n.split(' ')[1] ?? '').slice(0, 5);
  const active = results.filter((t) => t.is_active !== false);
  const exact = active.filter((t) => t.name === scientificName);
  const renamed = active.filter((t) => t.matched_term === scientificName && epithet(t.name) === epithet(scientificName));
  const hits = exact.length > 0 ? exact : renamed;
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Puts the name iNaturalist shows for the snapshot country first and keeps
 * the GBIF pick as another name. GBIF merges checklists from every
 * Spanish-speaking country, so its most repeated name is often not the one
 * used here (Panthera onca came out as "Otorongo").
 */
export function applyLocalName(entry: SpeciesEntry, taxon: InatTaxon | null | undefined): SpeciesEntry {
  const local = tidySpanishName(taxon?.preferred_common_name ?? '');
  if (local.length < 2) {
    const es = entry.vernacular.es;
    return es ? { ...entry, vernacular: { ...entry.vernacular, es: { ...es, name: tidySpanishName(es.name, true) } } } : entry;
  }
  const others: string[] = [];
  for (const raw of [entry.vernacular.es?.name, ...(entry.otherNamesEs ?? [])]) {
    const n = raw ? tidySpanishName(raw, true) : '';
    if (n.length >= 2 && ![local, ...others].some((x) => sameSpanishName(x, n))) others.push(n);
  }
  return {
    ...entry,
    vernacular: { ...entry.vernacular, es: { name: local, sources: ['iNaturalist'] } },
    otherNamesEs: others,
  };
}

/** GBIF key → category, from docs/specs/infra/reference/nom059-anexo-iii-2019.csv. */
export function parseNom059(csv: string): Map<number, Nom059Category> {
  const out = new Map<number, Nom059Category>();
  const rows = csv.split('\n').filter((l) => l && !l.startsWith('#')).map(splitCsvLine);
  const head = rows.shift() ?? [];
  const key = head.indexOf('gbif_key');
  const cat = head.indexOf('category');
  const infra = head.indexOf('infra_name');
  if (key < 0 || cat < 0 || infra < 0) throw new Error('NOM-059 CSV: expected columns are missing');
  for (const r of rows) {
    if (r[key] && !r[infra] && /^(E|P|A|Pr)$/.test(r[cat])) out.set(Number(r[key]), r[cat] as Nom059Category);
  }
  return out;
}

function splitCsvLine(line: string): string[] {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1]?.replace(/""/g, '"') ?? m[2] ?? '').trim());
}

/** A page is indexable in a locale only when it has a common name there (thin-content guard). */
export function isIndexable(entry: Pick<SpeciesEntry, 'vernacular'>, lang: Lang): boolean {
  return entry.vernacular[lang] !== null;
}

export type SpeciesGroup = 'birds' | 'mammals' | 'reptiles' | 'amphibians' | 'fish' | 'insects'
  | 'arachnids' | 'crustaceans' | 'plants' | 'fungi' | 'other';

const CLASS_GROUP: Record<string, SpeciesGroup> = {
  Aves: 'birds', Mammalia: 'mammals', Squamata: 'reptiles', Testudines: 'reptiles', Crocodylia: 'reptiles',
  Amphibia: 'amphibians', Insecta: 'insects', Arachnida: 'arachnids', Malacostraca: 'crustaceans',
};

/** The everyday group a species belongs to. GBIF leaves `class` empty for bony fish. */
export function speciesGroup(s: Pick<SpeciesEntry, 'kingdom' | 'phylum' | 'class'>): SpeciesGroup {
  if (s.kingdom === 'Plantae') return 'plants';
  if (s.kingdom === 'Fungi') return 'fungi';
  if (s.class && CLASS_GROUP[s.class]) return CLASS_GROUP[s.class];
  return s.phylum === 'Chordata' && !s.class ? 'fish' : 'other';
}

/** `?species=…&name=…` for the observe page, read back by src/lib/observe-species-param.ts. */
export function observeSpeciesQuery(entry: Pick<SpeciesEntry, 'scientificName' | 'vernacular'>, lang: Lang): string {
  const q = new URLSearchParams({ species: entry.scientificName });
  const name = entry.vernacular[lang]?.name;
  if (name) q.set('name', name);
  return `?${q.toString()}`;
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

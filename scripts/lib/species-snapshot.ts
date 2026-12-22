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
  /** An openly licensed photo of the species, or null when none was found. */
  photo?: SpeciesPhoto | null;
  /** When and where GBIF has records of it in the snapshot country. */
  records?: RecordSummary | null;
}

export type PhotoLicence = 'cc0' | 'cc-by' | 'cc-by-sa';

export interface SpeciesPhoto {
  /** iNaturalist photo id; the file is in iNaturalist's open data bucket. */
  id: number;
  ext: string;
  /** Size of the original, for the aspect ratio. */
  w: number;
  h: number;
  by: string;
  licence: PhotoLicence;
}

export interface RecordSummary {
  /** Records per month, January first. */
  months: number[];
  /** States with records, most first: name and count. Only the first few are kept. */
  states: [string, number][];
  /** How many states have at least one record. */
  stateCount: number;
}

export type Nom059Category = 'E' | 'P' | 'A' | 'Pr';

export interface SpeciesSnapshot {
  generatedAt: string;
  country: string;
  limit: number;
  /** When photos and records per month and state were read; they refresh on their own. */
  detailsAt?: string;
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

export interface InatPhoto {
  id: number;
  license_code?: string | null;
  url?: string;
  attribution_name?: string | null;
  native_page_url?: string | null;
  original_dimensions?: { width?: number; height?: number } | null;
}

export interface InatTaxon {
  id: number;
  name: string;
  is_active?: boolean;
  matched_term?: string;
  preferred_common_name?: string;
  taxon_photos?: { photo: InatPhoto }[];
}

export interface InatObservation { photos?: InatPhoto[]; user?: { login?: string; name?: string | null } }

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

export const PHOTO_LICENCES: Record<PhotoLicence, { label: string; url: string }> = {
  cc0: { label: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  'cc-by': { label: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
  'cc-by-sa': { label: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
};

/** Photos that pass every rule but show the wrong thing (docs/runbooks/species-guide.md). */
export const SKIP_PHOTOS = new Set<number>([
  610893, 610894, 2837422, 3157248, 3473427, 4752309, 6120722, 6277677, 9562653, 9784028,
  10759727, 11758944, 11844499, 11844502, 12104141, 19643723, 19821655, 20733759, 21710257, 24840365,
  27847207, 30015401, 30032508, 30793349, 31163287, 33798806, 36334171, 38115597, 38780899, 39318586,
  42437459, 42437468, 52384667, 55673439, 56740712, 58455635, 58927279, 59024227, 59428951, 60601154,
  61729759, 62157769, 62172121, 67594805, 71688845, 73842105, 79388250, 79739148, 79917883, 82145375,
  96847637, 106361068, 106911652, 108041874, 111043173, 127989341, 130915256, 133351199, 137025501, 138294937,
  148825462, 151610749, 158956388, 167266570, 167289413, 168634692, 171784914, 173282410, 184966002, 189147430,
  204318233, 215864920, 235879430, 241624239, 250510620, 264864048, 271073944, 276300354, 284354262, 285222298,
  285222908, 288032932, 300390611, 317742807, 317781337, 319003259, 321121908, 323592200, 324524447, 336486249,
  350111956, 350115951, 350116023, 350116051, 350116116, 351274321, 353688803, 369524855, 373444142, 383227785,
  388679777, 392140740, 413457527, 418547952, 422500297, 423208762, 424518346, 429668164, 438470002, 476241243,
  492731302, 498327025, 518643010, 524803847, 568516815, 568928350, 604350777, 608610047, 615002914, 690003604,
  699674409, 752198139,
]);

const PHOTO_URL = /^https:\/\/inaturalist-open-data\.s3\.amazonaws\.com\/photos\/(\d+)\/\w+\.(jpe?g|png)(?:\?.*)?$/i;

/**
 * A photo we may show: uploaded to iNaturalist by its author (not imported
 * from Flickr or Wikimedia, whose licence version we would not know), under
 * CC0, CC BY or CC BY-SA, and wide enough for the page.
 */
export function openPhoto(p: InatPhoto, author?: string | null): SpeciesPhoto | null {
  const licence = p.license_code?.toLowerCase() as PhotoLicence;
  const file = PHOTO_URL.exec(p.url ?? '');
  const { width: w = 0, height: h = 0 } = p.original_dimensions ?? {};
  const by = (p.attribution_name || author || '').trim();
  if (!Object.hasOwn(PHOTO_LICENCES, licence ?? '') || p.native_page_url || !file || Number(file[1]) !== p.id || !by || SKIP_PHOTOS.has(p.id)) return null;
  if (Math.min(w, h) < 400 || Math.max(w, h) / Math.min(w, h) > 2.2) return null;
  return { id: p.id, ext: file[2], w, h, by, licence };
}

/** The first usable photo among those iNaturalist's curators chose for the taxon. */
export function pickTaxonPhoto(taxon: InatTaxon | null | undefined): SpeciesPhoto | null {
  for (const { photo } of taxon?.taxon_photos ?? []) {
    const hit = openPhoto(photo);
    if (hit) return hit;
  }
  return null;
}

/** The first usable photo of verified observations, in the order they come. */
export function pickObservationPhoto(observations: InatObservation[]): SpeciesPhoto | null {
  for (const o of observations) {
    const hit = o.photos?.[0] ? openPhoto(o.photos[0], o.user?.name || o.user?.login) : null;
    if (hit) return hit;
  }
  return null;
}

export type PhotoSize = 'small' | 'medium' | 'large';
const PHOTO_MAX: Record<PhotoSize, number> = { small: 240, medium: 500, large: 1024 };

/** File URL and rendered size of one of the sizes iNaturalist keeps. */
export function photoFile(p: SpeciesPhoto, size: PhotoSize): { url: string; width: number; height: number } {
  const scale = Math.min(1, PHOTO_MAX[size] / Math.max(p.w, p.h));
  return {
    url: `https://inaturalist-open-data.s3.amazonaws.com/photos/${p.id}/${size}.${p.ext}`,
    width: Math.round(p.w * scale),
    height: Math.round(p.h * scale),
  };
}

export interface GbifFacet { field: string; counts: { name: string; count: number }[] }

/** States kept per species. */
const TOP_STATES = 5;

/**
 * Records per month and per state from GBIF's MONTH and GADM_LEVEL_1_GID
 * facets. `stateNames` maps GADM ids to names and decides what counts as a
 * state, so points that fall across the border are left out.
 */
export function summarizeRecords(facets: GbifFacet[], stateNames: Map<string, string>): RecordSummary | null {
  const counts = (field: string) => facets.find((f) => f.field === field)?.counts ?? [];
  const months = Array.from({ length: 12 }, () => 0);
  for (const { name, count } of counts('MONTH')) {
    const m = Number(name);
    if (m >= 1 && m <= 12) months[m - 1] = count;
  }
  const states = counts('GADM_LEVEL_1_GID')
    .flatMap(({ name, count }): [string, number][] => (stateNames.has(name) ? [[stateNames.get(name)!, count]] : []))
    .sort((a, b) => b[1] - a[1]);
  if (months.every((n) => n === 0) && states.length === 0) return null;
  return { months, states: states.slice(0, TOP_STATES), stateCount: states.length };
}

/**
 * The months (0 = January) with clearly more records, in calendar order and
 * starting after the longest gap (November, December, January). Null when
 * there are too few records or they spread over the year.
 */
export function peakMonths(months: number[]): number[] | null {
  const total = months.reduce((a, b) => a + b, 0);
  if (total < 50) return null;
  const top = months.map((n, i) => ({ n, i })).sort((a, b) => b.n - a.n || a.i - b.i).slice(0, 3);
  if (top.reduce((a, t) => a + t.n, 0) / total < 0.4) return null;
  const idx = top.map((t) => t.i).sort((a, b) => a - b);
  const gaps = idx.map((m, k) => (m - idx[(k + 2) % 3] + 12) % 12);
  const start = gaps.indexOf(Math.max(...gaps));
  return [0, 1, 2].map((k) => idx[(start + k) % 3]);
}

/** Up to `max` other species of the same family, the most recorded first. */
export function relatedSpecies(entry: SpeciesEntry, all: SpeciesEntry[], max = 6): SpeciesEntry[] {
  if (!entry.family) return [];
  return all
    .filter((s) => s.family === entry.family && s.key !== entry.key)
    .sort((a, b) => Number(b.genus === entry.genus) - Number(a.genus === entry.genus) || b.occurrences - a.occurrences)
    .slice(0, max);
}

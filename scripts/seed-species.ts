/**
 * npm run seed:species [-- --country=MX --limit=1000]
 *
 * Pulls the most-recorded species for a country from the public GBIF API
 * and writes a committed snapshot to src/data/species-<country>.json.
 * The site build reads only that file, never the network.
 *
 *   1. /v1/occurrence/search?country=MX&facet=speciesKey  → top N species keys
 *   2. /v1/species/{key}                                   → accepted name + classification
 *   3. /v1/species/{key}/vernacularNames                   → EN / ES common names
 *   4. iNaturalist /v1/taxa (locale=es, the country's place) → the Spanish name
 *      used in that country, shown first; the GBIF one becomes another name
 *   5. the NOM-059 reference CSV in this repo               → protected species (MX)
 *
 * `--names-only` skips 1-3 and redoes 4-5 on the committed snapshot.
 *
 * Refuses to overwrite the snapshot when the run looks broken (empty facet,
 * too many failed lookups), so a partial GBIF outage cannot silently shrink
 * the committed data.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyLocalName,
  assignSlugs,
  matchInatTaxon,
  parseNom059,
  pickVernacular,
  type GbifVernacular,
  type InatTaxon,
  type SpeciesEntry,
  type SpeciesSnapshot,
} from './lib/species-snapshot.ts';

const API = 'https://api.gbif.org/v1';
const MAX_LIMIT = 1000;
const CONCURRENCY = 6;
const INAT = 'https://api.inaturalist.org/v1';
/** iNaturalist asks for at most ~60 requests a minute. */
const INAT_PAUSE_MS = 1100;
const INAT_PLACE: Record<string, number> = { MX: 6793 };
const UA = 'rastrum-seed-species/1 (+https://rastrum.org)';

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const country = arg('country', 'MX').toUpperCase();
const limit = Math.min(Number(arg('limit', String(MAX_LIMIT))) || MAX_LIMIT, MAX_LIMIT);
if (!/^[A-Z]{2}$/.test(country)) throw new Error(`--country must be ISO 3166-1 alpha-2, got ${country}`);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, `src/data/species-${country.toLowerCase()}.json`);

async function getJson<T>(url: string, attempt = 1): Promise<T> {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (res.ok) return (await res.json()) as T;
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    return getJson<T>(url, attempt + 1);
  }
  throw new Error(`GET ${url} → ${res.status}`);
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

interface FacetResponse { facets: { counts: { name: string; count: number }[] }[] }
interface GbifSpecies {
  key: number;
  canonicalName?: string;
  authorship?: string;
  rank?: string;
  taxonomicStatus?: string;
  kingdom?: string; phylum?: string; class?: string; order?: string; family?: string; genus?: string;
}

const previous: SpeciesSnapshot | null = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : null;
const namesOnly = process.argv.includes('--names-only');
if (namesOnly && !previous) throw new Error(`--names-only needs an existing ${OUT}`);

const base = namesOnly && previous ? previous : await fetchFromGbif();
const species = addNom059(await addLocalNames(base.species));
const snapshot: SpeciesSnapshot = { ...base, species };

async function fetchFromGbif(): Promise<SpeciesSnapshot> {
  const occurrenceQuery = `${API}/occurrence/search?country=${country}&facet=speciesKey&facetLimit=${limit}&limit=0`;
  const facet = await getJson<FacetResponse>(occurrenceQuery);
  const counts = facet.facets?.[0]?.counts ?? [];
  if (counts.length === 0) throw new Error('GBIF facet returned no species; refusing to write an empty snapshot');
  console.log(`[seed-species] ${counts.length} species keys for ${country}`);

  let failed = 0;
  const rows = await pool(counts, CONCURRENCY, async ({ name, count }) => {
    const key = Number(name);
    try {
      const [sp, vn] = await Promise.all([
        getJson<GbifSpecies>(`${API}/species/${key}`),
        getJson<{ results: GbifVernacular[] }>(`${API}/species/${key}/vernacularNames?limit=1000`),
      ]);
      if (sp.rank !== 'SPECIES' || sp.taxonomicStatus !== 'ACCEPTED' || !sp.canonicalName) return null;
      return {
        key,
        scientificName: sp.canonicalName,
        authorship: sp.authorship?.trim() ?? '',
        rank: 'species',
        kingdom: sp.kingdom ?? null,
        phylum: sp.phylum ?? null,
        class: sp.class ?? null,
        order: sp.order ?? null,
        family: sp.family ?? null,
        genus: sp.genus ?? null,
        occurrences: count,
        vernacular: {
          en: pickVernacular(vn.results ?? [], 'en', country),
          es: pickVernacular(vn.results ?? [], 'es', country),
        },
      };
    } catch (e) {
      failed++;
      console.warn(`[seed-species] skip ${key}: ${(e as Error).message}`);
      return null;
    }
  });

  if (failed > counts.length * 0.05) {
    throw new Error(`${failed}/${counts.length} lookups failed; refusing to write a partial snapshot`);
  }

  const species: SpeciesEntry[] = assignSlugs(rows.filter((r): r is NonNullable<typeof r> => r !== null))
    .sort((a, b) => a.slug.localeCompare(b.slug));

  return {
    generatedAt: new Date().toISOString(),
    country,
    limit,
    source: {
      name: 'GBIF Backbone Taxonomy and GBIF.org occurrence search',
      url: 'https://www.gbif.org/',
      licence: 'CC BY 4.0',
      licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
      occurrenceQuery,
    },
    species,
  };
}

/** Spanish names as used in the country; ids found once are kept in the snapshot. */
async function addLocalNames(list: SpeciesEntry[]): Promise<SpeciesEntry[]> {
  const place = INAT_PLACE[country];
  if (!place) return list;
  const query = `locale=es&preferred_place_id=${place}`;
  const pause = () => new Promise((r) => setTimeout(r, INAT_PAUSE_MS));
  const known = new Map((previous?.species ?? []).map((s) => [s.key, s.inatId]));
  const ids = new Map<number, number>();
  for (const s of list) {
    const id = s.inatId ?? known.get(s.key);
    if (id) { ids.set(s.key, id); continue; }
    const hit = await getJson<{ results: InatTaxon[] }>(
      `${INAT}/taxa?q=${encodeURIComponent(s.scientificName)}&rank=species&per_page=10&${query}`,
    );
    const match = matchInatTaxon(s.scientificName, hit.results);
    if (match) ids.set(s.key, match.id);
    await pause();
  }
  const taxa = new Map<number, InatTaxon>();
  const all = [...new Set(ids.values())];
  for (let i = 0; i < all.length; i += 30) {
    const page = await getJson<{ results: InatTaxon[] }>(`${INAT}/taxa/${all.slice(i, i + 30).join(',')}?${query}`);
    for (const t of page.results) taxa.set(t.id, t);
    await pause();
  }
  if (taxa.size < list.length * 0.8) {
    throw new Error(`iNaturalist answered for ${taxa.size}/${list.length} species; refusing to write`);
  }
  return list.map((s) => {
    const id = ids.get(s.key) ?? null;
    return { ...applyLocalName(s, id ? taxa.get(id) : null), inatId: id };
  });
}

function addNom059(list: SpeciesEntry[]): SpeciesEntry[] {
  if (country !== 'MX') return list;
  const listed = parseNom059(readFileSync(resolve(ROOT, 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv'), 'utf8'));
  return list.map((s) => ({ ...s, nom059: listed.get(s.key) ?? null }));
}

mkdirSync(dirname(OUT), { recursive: true });
// One species per line: small file, readable diffs on refresh.
const { species: list, ...meta } = snapshot;
const body = JSON.stringify(meta, null, 1).replace(/\n}$/, '');
const lines = list.map((s) => '  ' + JSON.stringify(s)).join(',\n');
writeFileSync(`${OUT}.tmp`, `${body},\n "species": [\n${lines}\n ]\n}\n`);
renameSync(`${OUT}.tmp`, OUT);
const withEn = species.filter((s) => s.vernacular.en).length;
const withEs = species.filter((s) => s.vernacular.es).length;
console.log(`[seed-species] wrote ${species.length} species (EN names: ${withEn}, ES names: ${withEs}) → ${OUT}`);

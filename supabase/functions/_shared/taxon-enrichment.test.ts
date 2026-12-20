import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { planEnrichment, parseWikiSummary, WIKIPEDIA_LICENSE, type TaxonRow } from './taxon-enrichment.ts';

const EMPTY_ROW: TaxonRow = {
  id: 't1', scientific_name: 'Puma concolor',
  kingdom: null, phylum: null, class: null, order: null, family: null, genus: null,
  gbif_taxon_key: null, common_name_es: null, common_name_en: null,
  description_es: null, description_en: null,
};

const MATCH_EXACT = {
  usageKey: 2435099, status: 'ACCEPTED', matchType: 'EXACT', confidence: 99,
  canonicalName: 'Puma concolor', rank: 'SPECIES',
  kingdom: 'Animalia', phylum: 'Chordata', class: 'Mammalia', order: 'Carnivora', family: 'Felidae', genus: 'Puma',
};

const VERNACULARS = { results: [
  { vernacularName: 'puma', language: 'spa', source: 'A' },
  { vernacularName: 'Puma', language: 'spa', source: 'B', country: 'MX' },
  { vernacularName: 'león de montaña', language: 'spa', source: 'C' },
  { vernacularName: 'Cougar', language: 'eng', source: 'A', preferred: true },
  { vernacularName: 'mountain lion', language: 'eng', source: 'B' },
] };

const wiki = (lang: string) => ({
  type: 'standard',
  title: 'Puma concolor',
  extract: lang === 'es'
    ? 'El puma (Puma concolor) es un mamífero carnívoro de la familia Felidae nativo de América.'
    : 'The cougar (Puma concolor) is a large cat of the family Felidae native to the Americas.',
  content_urls: { desktop: { page: `https://${lang}.wikipedia.org/wiki/Puma_concolor` } },
});

type Routes = { match?: unknown; vern?: unknown; wikiEs?: unknown | 404; wikiEn?: unknown | 404 };

function fakeFetch(routes: Routes, calls: string[] = []): typeof fetch {
  return ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    if (url.includes('/v1/species/match')) return json(routes.match ?? { matchType: 'NONE' });
    if (url.includes('/vernacularNames')) return json(routes.vern ?? { results: [] });
    const host = new URL(url).hostname;
    if (host === 'es.wikipedia.org') return routes.wikiEs === 404 || routes.wikiEs === undefined ? json({}, 404) : json(routes.wikiEs);
    if (host === 'en.wikipedia.org') return routes.wikiEn === 404 || routes.wikiEn === undefined ? json({}, 404) : json(routes.wikiEn);
    return json({}, 404);
  }) as typeof fetch;
}

Deno.test('taxon enrichment: exact match fills key, lineage, names and attributed descriptions', async () => {
  const plan = await planEnrichment(EMPTY_ROW, {
    fetcher: fakeFetch({ match: MATCH_EXACT, vern: VERNACULARS, wikiEs: wiki('es'), wikiEn: wiki('en') }),
  });
  assertEquals(plan.gbifKey, 2435099);
  assertEquals(plan.update.kingdom, 'Animalia');
  assertEquals(plan.update.genus, 'Puma');
  assertEquals(plan.update.common_name_es, 'Puma');
  assertEquals(plan.update.common_name_en, 'Cougar');
  assertEquals(plan.update.description_es?.startsWith('El puma (Puma concolor)'), true);
  assertEquals(plan.update.description_es_source_url, 'https://es.wikipedia.org/wiki/Puma_concolor');
  assertEquals(plan.update.description_es_license, WIKIPEDIA_LICENSE);
  assertEquals(plan.update.description_en_license, WIKIPEDIA_LICENSE);
});

Deno.test('taxon enrichment: fuzzy match below 90 leaves the key NULL and skips vernaculars', async () => {
  const calls: string[] = [];
  const plan = await planEnrichment(EMPTY_ROW, {
    fetcher: fakeFetch({ match: { ...MATCH_EXACT, matchType: 'FUZZY', confidence: 82 }, vern: VERNACULARS }, calls),
  });
  assertEquals(plan.gbifKey, null);
  assertEquals(plan.update.common_name_es, undefined);
  assertEquals(calls.some((u) => u.includes('/vernacularNames')), false);
  assertEquals(plan.update.kingdom, 'Animalia');
});

Deno.test('taxon enrichment: a synonym looks names up by the accepted key but does not store it', async () => {
  const calls: string[] = [];
  const plan = await planEnrichment(EMPTY_ROW, {
    fetcher: fakeFetch({ match: { ...MATCH_EXACT, status: 'SYNONYM', usageKey: 1, acceptedUsageKey: 2435099 }, vern: VERNACULARS }, calls),
  });
  assertEquals(plan.gbifKey, null);
  assertEquals(calls.some((u) => u.includes('/species/2435099/vernacularNames')), true);
  assertEquals(plan.update.common_name_en, 'Cougar');
});

Deno.test('taxon enrichment: GBIF unreachable is reported so the attempt is not recorded', async () => {
  const failing = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/v1/species/match')) return Promise.reject(new Error('timeout'));
    return Promise.resolve(new Response('{}', { status: 404 }));
  }) as typeof fetch;
  const plan = await planEnrichment(EMPTY_ROW, { fetcher: failing });
  assertEquals(plan.gbifAnswered, false);
});

Deno.test('taxon enrichment: complete lineage and key skip the GBIF match request', async () => {
  const calls: string[] = [];
  const row: TaxonRow = { ...EMPTY_ROW, kingdom: 'Animalia', phylum: 'Chordata', class: 'Mammalia',
    order: 'Carnivora', family: 'Felidae', genus: 'Puma', gbif_taxon_key: 2435099 };
  const plan = await planEnrichment(row, { fetcher: fakeFetch({ vern: VERNACULARS }, calls) });
  assertEquals(calls.some((u) => u.includes('/species/match')), false);
  assertEquals(plan.gbifAnswered, true);
  assertEquals(plan.update.common_name_es, 'Puma');
});

Deno.test('taxon enrichment: no vernacular names leaves common names NULL', async () => {
  const plan = await planEnrichment(EMPTY_ROW, {
    fetcher: fakeFetch({ match: MATCH_EXACT, vern: { results: [] } }),
  });
  assertEquals(plan.update.common_name_es, undefined);
  assertEquals(plan.update.common_name_en, undefined);
});

Deno.test('taxon enrichment: Wikipedia 404 leaves the description and its attribution NULL', async () => {
  const plan = await planEnrichment(EMPTY_ROW, {
    fetcher: fakeFetch({ match: MATCH_EXACT, vern: VERNACULARS, wikiEs: 404, wikiEn: wiki('en') }),
  });
  assertEquals(plan.update.description_es, undefined);
  assertEquals(plan.update.description_es_source_url, undefined);
  assertEquals(plan.update.description_es_license, undefined);
  assertEquals(plan.update.description_en_license, WIKIPEDIA_LICENSE);
});

Deno.test('taxon enrichment: never overwrites a filled value and skips its lookups', async () => {
  const calls: string[] = [];
  const row: TaxonRow = {
    ...EMPTY_ROW, kingdom: 'Animalia', gbif_taxon_key: 7,
    common_name_es: 'Mi nombre', common_name_en: 'My name',
    description_es: 'Escrito a mano.', description_en: 'Hand written.',
  };
  const plan = await planEnrichment(row, {
    fetcher: fakeFetch({ match: MATCH_EXACT, vern: VERNACULARS, wikiEs: wiki('es'), wikiEn: wiki('en') }, calls),
  });
  assertEquals(plan.gbifKey, null);
  assertEquals('kingdom' in plan.update, false);
  assertEquals('common_name_es' in plan.update, false);
  assertEquals('description_en' in plan.update, false);
  assertEquals(calls.some((u) => new URL(u).hostname.endsWith('.wikipedia.org') || u.includes('/vernacularNames')), false);
});

Deno.test('taxon enrichment: a Wikipedia page that does not name the taxon is rejected', () => {
  assertEquals(parseWikiSummary({
    type: 'standard', title: 'Puma (brand)',
    extract: 'Puma SE is a German multinational company that designs and manufactures footwear.',
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Puma_(brand)' } },
  }, 'Puma concolor'), null);
  assertEquals(parseWikiSummary({ ...wiki('en'), type: 'disambiguation' }, 'Puma concolor'), null);
});

Deno.test('taxon enrichment: relevance is whole-word, and one-word names need the article title', () => {
  const page = (title: string, extract: string) => ({
    type: 'standard', title, extract,
    content_urls: { desktop: { page: `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}` } },
  });
  // A genus name only inside a longer word.
  assertEquals(parseWikiSummary(page('Boston', 'Boston is the capital and most populous city of Massachusetts in the United States.'), 'Bos'), null);
  // A genus name as a word, but the article is about something else.
  assertEquals(parseWikiSummary(page('Puma (brand)', 'Puma SE is a German multinational company that designs athletic footwear.'), 'Puma'), null);
  // The genus article itself.
  assertEquals(parseWikiSummary(page('Puma', 'Puma is a genus in the family Felidae whose only extant species is the cougar.'), 'Puma')?.url,
    'https://en.wikipedia.org/wiki/Puma');
  // A binomial named in prose under a common-name title.
  assertEquals(parseWikiSummary(page('Cougar', 'The cougar (Puma concolor) is a large cat of the family Felidae native to the Americas.'), 'Puma concolor')?.url,
    'https://en.wikipedia.org/wiki/Cougar');
  // The binomial only as a prefix of another word is not a mention.
  assertEquals(parseWikiSummary(page('Something', 'Puma concolorata is not a real name, but this sentence is long enough.'), 'Puma concolor'), null);
});

Deno.test('taxon enrichment: a species redirected to its genus article is rejected', () => {
  const genusPage = {
    type: 'standard', title: 'Xus',
    extract: 'Xus es un género de plantas. Incluye las especies Xus major y Xus minor, entre otras.',
    content_urls: { desktop: { page: 'https://es.wikipedia.org/wiki/Xus' } },
  };
  assertEquals(parseWikiSummary(genusPage, 'Xus minor'), null);
  const familyPage = { ...genusPage, title: 'Xaceae',
    extract: 'Xaceae es una familia de plantas. Uno de sus miembros es Xus minor, de México.' };
  assertEquals(parseWikiSummary(familyPage, 'Xus minor'), null);
});

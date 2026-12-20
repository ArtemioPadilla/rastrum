// Taxon enrichment beyond lineage: GBIF accepted key, common names from GBIF
// vernacular names, and short descriptions from the Wikipedia REST summary
// (CC BY-SA 4.0, stored with its source URL for attribution).
//
// Pure apart from the injectable fetcher, so it runs under Deno (enrich-taxon)
// and vitest alike. Every fill is "only if empty": a non-empty value in the
// row is never overwritten.

import { lookupGbifMatch, type Lineage } from './gbif.ts';

export type Lang = 'en' | 'es';
export type Fetcher = typeof fetch;

export const WIKIPEDIA_LICENSE = 'CC BY-SA 4.0';
export const DESCRIPTION_MAX_CHARS = 2000;
export const REQUEST_TIMEOUT_MS = 8_000;
// Identifies the client without personal data, as Wikimedia's API policy asks.
export const USER_AGENT = 'Rastrum/1.0 (https://rastrum.org; taxon enrichment)';

export type TaxonRow = {
  id: string;
  scientific_name: string;
  kingdom: string | null;
  phylum: string | null;
  class: string | null;
  order: string | null;
  family: string | null;
  genus: string | null;
  gbif_taxon_key: number | null;
  common_name_es: string | null;
  common_name_en: string | null;
  description_es: string | null;
  description_en: string | null;
  enrich_attempted_at?: string | null;
};

export type TaxonUpdate = Partial<{
  kingdom: string; phylum: string; class: string; order: string; family: string; genus: string;
  common_name_es: string; common_name_en: string;
  description_es: string; description_en: string;
  description_es_source_url: string; description_en_source_url: string;
  description_es_license: string; description_en_license: string;
}>;

export type EnrichmentPlan = {
  update: TaxonUpdate;
  /** Set separately: gbif_taxon_key is UNIQUE and may already belong to another row. */
  gbifKey: number | null;
  /** False when GBIF did not answer (network/5xx): the attempt should not count. */
  gbifAnswered: boolean;
  notes: string[];
};

const LINEAGE_COLUMNS = ['kingdom', 'phylum', 'class', 'order', 'family', 'genus'] as const;

/** True when at least one column enrich-taxon can fill is empty. */
export function needsEnrichment(row: TaxonRow): boolean {
  return LINEAGE_COLUMNS.some((c) => empty(row[c]))
    || row.gbif_taxon_key == null
    || empty(row.common_name_es) || empty(row.common_name_en)
    || empty(row.description_es) || empty(row.description_en);
}

const empty = (v: string | null | undefined) => v == null || v.trim() === '';

// Same timeout discipline as the GBIF match call: a stalled request must not
// hold a batch past the Edge Function wall-clock limit.
async function fetchJson(url: string, headers: Record<string, string>, fetcher: Fetcher): Promise<unknown | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetcher(url, { headers, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── GBIF vernacular names ────────────────────────────────────────────────
// Mirrors pickVernacular() in scripts/lib/species-snapshot.ts (kept in step
// by tests/unit/taxon-enrichment-parity.test.ts): group names case-
// insensitively, score = distinct checklists + 2 if preferred + 1 if used in
// the country, first-seen wins ties.

export interface GbifVernacular {
  vernacularName?: string;
  language?: string;
  preferred?: boolean;
  source?: string;
  country?: string;
}

const GBIF_LANG: Record<Lang, string> = { en: 'eng', es: 'spa' };

export function pickVernacularName(rows: GbifVernacular[], lang: Lang, country = 'MX'): string | null {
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
  let best: { name: string; score: number; order: number } | null = null;
  for (const g of groups.values()) {
    const score = Math.max(g.sources.size, 1) + (g.preferred ? 2 : 0) + (g.local ? 1 : 0);
    if (!best || score > best.score || (score === best.score && g.order < best.order)) {
      best = { name: g.name, score, order: g.order };
    }
  }
  if (!best) return null;
  return best.name.charAt(0).toLocaleUpperCase() + best.name.slice(1);
}

export async function fetchVernaculars(key: number, fetcher: Fetcher = fetch): Promise<GbifVernacular[]> {
  const json = await fetchJson(
    `https://api.gbif.org/v1/species/${key}/vernacularNames?limit=300`,
    { accept: 'application/json', 'user-agent': USER_AGENT },
    fetcher,
  ) as { results?: unknown } | null;
  return json && Array.isArray(json.results) ? json.results as GbifVernacular[] : [];
}

// ── Wikipedia REST summary ───────────────────────────────────────────────

export type WikiSummary = { extract: string; url: string };

// Accepts only a standard article that is about the taxon:
// - a one-word name (genus or higher) must be the article title and appear
//   as a whole word in the extract;
// - a longer name must be the title, or appear as whole words in the first
//   sentence of an article not titled with its genus (a species that
//   redirects to its genus page lists itself in the genus summary).
// So a brand or place, a partial-word hit or the parent genus article is
// not stored as the taxon description.
function mentionsWholeName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
}

export function parseWikiSummary(json: unknown, scientificName: string): WikiSummary | null {
  if (!json || typeof json !== 'object') return null;
  const j = json as Record<string, unknown>;
  if (j.type !== 'standard') return null;
  const extract = typeof j.extract === 'string' ? j.extract.trim().replace(/\s+/g, ' ') : '';
  if (extract.length < 40) return null;
  const title = typeof j.title === 'string' ? j.title.trim() : '';
  const name = scientificName.trim().replace(/\s+/g, ' ');
  if (!name) return null;
  const lc = (v: string) => v.toLocaleLowerCase();
  const titleIsName = lc(title) === lc(name);
  const words = name.split(' ');
  if (words.length === 1) {
    if (!(titleIsName && mentionsWholeName(extract, name))) return null;
  } else if (!titleIsName) {
    if (lc(title) === lc(words[0])) return null;
    const firstSentence = extract.split(/(?<=[.!?])\s/)[0] ?? extract;
    if (!mentionsWholeName(firstSentence, name)) return null;
  }
  const urls = j.content_urls as { desktop?: { page?: unknown } } | undefined;
  const url = typeof urls?.desktop?.page === 'string' ? urls.desktop.page : '';
  if (!url.startsWith('https://')) return null;
  const clipped = extract.length > DESCRIPTION_MAX_CHARS
    ? extract.slice(0, DESCRIPTION_MAX_CHARS - 1).replace(/\s+\S*$/, '') + '…'
    : extract;
  return { extract: clipped, url };
}

export async function fetchWikiSummary(
  lang: Lang, scientificName: string, fetcher: Fetcher = fetch,
): Promise<WikiSummary | null> {
  const title = encodeURIComponent(scientificName.trim().replace(/ /g, '_'));
  const json = await fetchJson(
    `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${title}?redirect=true`,
    { accept: 'application/json', 'user-agent': USER_AGENT, 'api-user-agent': USER_AGENT },
    fetcher,
  );
  return json === null ? null : parseWikiSummary(json, scientificName);
}

// ── Plan ─────────────────────────────────────────────────────────────────

function lineageUpdate(row: TaxonRow, lineage: Lineage | null): TaxonUpdate {
  const upd: TaxonUpdate = {};
  if (!lineage) return upd;
  if (empty(row.kingdom) && lineage.kingdom) upd.kingdom = lineage.kingdom;
  if (empty(row.phylum)  && lineage.phylum)  upd.phylum  = lineage.phylum;
  if (empty(row.class)   && lineage.class)   upd.class   = lineage.class;
  if (empty(row.order)   && lineage.order)   upd.order   = lineage.order;
  if (empty(row.family)  && lineage.family)  upd.family  = lineage.family;
  if (empty(row.genus)   && lineage.genus)   upd.genus   = lineage.genus;
  return upd;
}

export type PlanOpts = {
  fetcher?: Fetcher;
  /** Awaited between outbound requests (GBIF and Wikipedia rate etiquette). */
  pause?: () => Promise<void>;
};

export async function planEnrichment(row: TaxonRow, opts: PlanOpts = {}): Promise<EnrichmentPlan> {
  const fetcher = opts.fetcher ?? fetch;
  const pause = opts.pause ?? (() => Promise.resolve());
  const notes: string[] = [];

  // Nothing left for /species/match to fill: skip the request.
  const needMatch = row.gbif_taxon_key == null || LINEAGE_COLUMNS.some((c) => empty(row[c]));
  const match = needMatch ? await lookupGbifMatch(row.scientific_name, { fetcher }) : null;
  const gbifAnswered = !needMatch || match !== null;
  if (!gbifAnswered) notes.push('gbif match failed');
  const update: TaxonUpdate = lineageUpdate(row, match?.lineage ?? null);
  // A synonym's accepted key belongs to the accepted name's row (the column
  // is UNIQUE); it is used to look up names but not stored here.
  const gbifKey = row.gbif_taxon_key == null && match && !match.isSynonym ? match.acceptedKey : null;

  const key = row.gbif_taxon_key ?? match?.acceptedKey ?? null;
  if (key != null && (empty(row.common_name_es) || empty(row.common_name_en))) {
    await pause();
    const rows = await fetchVernaculars(key, fetcher);
    for (const lang of ['es', 'en'] as const) {
      const col = `common_name_${lang}` as const;
      if (!empty(row[col])) continue;
      const name = pickVernacularName(rows, lang);
      if (name) update[col] = name;
    }
  }

  for (const lang of ['es', 'en'] as const) {
    const col = `description_${lang}` as const;
    if (!empty(row[col])) continue;
    await pause();
    const summary = await fetchWikiSummary(lang, row.scientific_name, fetcher);
    if (!summary) continue;
    update[col] = summary.extract;
    update[`description_${lang}_source_url`] = summary.url;
    update[`description_${lang}_license`] = WIKIPEDIA_LICENSE;
  }

  return { update, gbifKey, gbifAnswered, notes };
}

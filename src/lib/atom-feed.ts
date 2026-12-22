// Build-time Atom 1.0 feeds (audit 2026-12-19 R11). Pure: no fetch, no DOM.
// The observation feed never carries coordinates; sensitive or dead-organism
// observations carry no image.

export const SITE = 'https://rastrum.org';
export type FeedLang = 'en' | 'es';

export const FEED_PATHS: Record<FeedLang, { observations: string; species: string }> = {
  en: { observations: '/en/feed/observations.xml', species: '/en/feed/species.xml' },
  es: { observations: '/es/feed/observaciones.xml', species: '/es/feed/especies.xml' },
};

export const OBSERVATION_FEED_LIMIT = 50;
export const SPECIES_FEED_LIMIT = 100;

export interface FeedLabels {
  observations_title: string;
  observations_subtitle: string;
  species_title: string;
  species_subtitle: string;
  unidentified: string;
  observed_on: string;
  observed_on_in: string;
  species_summary: string;
}

export interface AtomEntry {
  id: string;
  title: string;
  link: string;
  updated: string;
  published?: string;
  summary: string;
  rights?: string;
  imageUrl?: string;
  imageAlt?: string;
}

export interface AtomFeed {
  id: string;
  title: string;
  subtitle: string;
  selfUrl: string;
  alternateUrl: string;
  lang: FeedLang;
  updated: string;
  entries: AtomEntry[];
}

// XML 1.0 forbids most C0 controls even when escaped; drop them.
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export function xmlEscape(value: string): string {
  return value
    .replace(INVALID_XML, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** RFC 3339 UTC timestamp, or `fallback` when the input does not parse. */
export function rfc3339(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}

function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

function el(name: string, text: string, indent = '    '): string {
  return `${indent}<${name}>${xmlEscape(text)}</${name}>`;
}

export function renderAtom(feed: AtomFeed): string {
  const entries = feed.entries.map((e) => {
    const lines = [
      '  <entry>',
      el('id', e.id),
      el('title', e.title),
      `    <link rel="alternate" type="text/html" href="${xmlEscape(e.link)}"/>`,
      el('updated', e.updated),
    ];
    if (e.published) lines.push(el('published', e.published));
    lines.push(el('summary', e.summary));
    if (e.imageUrl) {
      const html = `<p>${xmlEscape(e.summary)}</p><p><img src="${xmlEscape(e.imageUrl)}" alt="${xmlEscape(e.imageAlt ?? e.title)}" loading="lazy"/></p>`;
      lines.push(`    <content type="html">${xmlEscape(html)}</content>`);
      lines.push(`    <link rel="enclosure" href="${xmlEscape(e.imageUrl)}"/>`);
    }
    if (e.rights) lines.push(el('rights', e.rights));
    lines.push('  </entry>');
    return lines.join('\n');
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${feed.lang}">`,
    el('id', feed.id, '  '),
    el('title', feed.title, '  '),
    el('subtitle', feed.subtitle, '  '),
    el('updated', feed.updated, '  '),
    `  <link rel="self" type="application/atom+xml" href="${xmlEscape(feed.selfUrl)}"/>`,
    `  <link rel="alternate" type="text/html" href="${xmlEscape(feed.alternateUrl)}"/>`,
    '  <author>',
    el('name', 'Rastrum'),
    el('uri', SITE),
    '  </author>',
    `  <icon>${SITE}/favicon.svg</icon>`,
    ...entries,
    '</feed>',
    '',
  ].join('\n');
}

function latest(entries: AtomEntry[], fallback: string): string {
  let max = '';
  for (const e of entries) if (e.updated > max) max = e.updated;
  return max || fallback;
}

// ── Observations ────────────────────────────────────────────────────────────

/** Shape of the anon PostgREST row. Deliberately has no coordinate fields. */
export interface FeedObservationRow {
  id: string;
  observed_at: string | null;
  created_at: string | null;
  updated_at?: string | null;
  state_province?: string | null;
  obscure_level?: string | null;
  content_sensitive?: boolean | null;
  vital_status?: string | null;
  license?: string | null;
  identifications?: {
    scientific_name: string | null;
    is_primary: boolean | null;
    taxa?: { common_name_en: string | null; common_name_es: string | null } | null;
  }[] | null;
  media_files?: {
    url: string | null;
    thumbnail_url: string | null;
    is_primary: boolean | null;
    media_type: string | null;
    deleted_at: string | null;
  }[] | null;
}

export function observationUrl(id: string): string {
  return `${SITE}/share/obs/?id=${encodeURIComponent(id)}`;
}

/** No image for sensitive content or dead organisms (roadkill, carcasses). */
export function imageAllowed(row: Pick<FeedObservationRow, 'content_sensitive' | 'vital_status'>): boolean {
  return row.content_sensitive !== true && row.vital_status !== 'dead';
}

function pickPhoto(row: FeedObservationRow): string | undefined {
  const photos = (row.media_files ?? []).filter(
    (m) => m && m.deleted_at == null && m.media_type === 'photo' && (m.thumbnail_url || m.url),
  );
  const photo = photos.find((m) => m.is_primary) ?? photos[0];
  const src = photo?.thumbnail_url || photo?.url || '';
  return /^https:\/\//.test(src) ? src : undefined;
}

export function observationEntry(row: FeedObservationRow, lang: FeedLang, labels: FeedLabels, now: string): AtomEntry {
  const ids = row.identifications ?? [];
  const primary = ids.find((i) => i?.is_primary) ?? null;
  const scientific = primary?.scientific_name?.trim() || '';
  const common = (lang === 'es' ? primary?.taxa?.common_name_es : primary?.taxa?.common_name_en)?.trim() || '';
  const title = scientific
    ? common && common.toLowerCase() !== scientific.toLowerCase() ? `${common} (${scientific})` : scientific
    : labels.unidentified;
  const observed = rfc3339(row.observed_at ?? row.created_at, now);
  const date = observed.slice(0, 10);
  // A state is an admin region, never a coordinate; still withheld for 'full'.
  const region = row.obscure_level === 'full' ? '' : row.state_province?.trim() || '';
  const summary = region
    ? fill(labels.observed_on_in, { name: title, date, region })
    : fill(labels.observed_on, { name: title, date });
  const published = rfc3339(row.created_at, observed);
  const updated = rfc3339(row.updated_at, published);
  const entry: AtomEntry = {
    id: `tag:rastrum.org,2026:${lang}:observation:${row.id}`,
    title,
    link: observationUrl(row.id),
    updated: updated < published ? published : updated,
    published,
    summary,
  };
  if (row.license) entry.rights = row.license;
  if (imageAllowed(row)) {
    const img = pickPhoto(row);
    if (img) {
      entry.imageUrl = img;
      entry.imageAlt = title;
    }
  }
  return entry;
}

export function buildObservationFeed(
  rows: FeedObservationRow[],
  lang: FeedLang,
  labels: FeedLabels,
  now: string,
): string {
  const entries = rows
    .filter((r) => r && typeof r.id === 'string' && r.id)
    .slice(0, OBSERVATION_FEED_LIMIT)
    .map((r) => observationEntry(r, lang, labels, now));
  const selfUrl = `${SITE}${FEED_PATHS[lang].observations}`;
  return renderAtom({
    id: selfUrl,
    title: labels.observations_title,
    subtitle: labels.observations_subtitle,
    selfUrl,
    alternateUrl: `${SITE}${lang === 'es' ? '/es/explorar/recientes/' : '/en/explore/recent/'}`,
    lang,
    updated: latest(entries, now),
    entries,
  });
}

// ── Species ─────────────────────────────────────────────────────────────────

export interface FeedSpecies {
  key: number;
  scientificName: string;
  slug: string;
  family: string | null;
  order: string | null;
  occurrences: number;
  vernacular: Record<FeedLang, { name: string } | null>;
}

const SPECIES_ROUTE: Record<FeedLang, string> = { en: '/en/species/', es: '/es/especies/' };

/** Species with a common name in `lang`, most GBIF occurrences first, stable. */
export function selectFeedSpecies<T extends FeedSpecies>(species: T[], lang: FeedLang, limit = SPECIES_FEED_LIMIT): T[] {
  return species
    .filter((s) => s.vernacular[lang] !== null)
    .sort((a, b) => b.occurrences - a.occurrences || a.scientificName.localeCompare(b.scientificName))
    .slice(0, limit);
}

export function buildSpeciesFeed(
  species: FeedSpecies[],
  generatedAt: string,
  lang: FeedLang,
  labels: FeedLabels,
  now: string,
): string {
  const updated = rfc3339(generatedAt, now);
  const nf = new Intl.NumberFormat(lang === 'es' ? 'es-MX' : 'en-US');
  const entries = selectFeedSpecies(species, lang).map((s): AtomEntry => {
    const common = s.vernacular[lang]?.name ?? '';
    const ranks = [s.family, s.order].filter(Boolean).join(' · ');
    const classification = ranks ? ` — ${ranks}` : '';
    return {
      id: `tag:rastrum.org,2026:${lang}:species:${s.key}`,
      title: common ? `${common} (${s.scientificName})` : s.scientificName,
      link: `${SITE}${SPECIES_ROUTE[lang]}${s.slug}/`,
      updated,
      summary: fill(labels.species_summary, {
        name: s.scientificName,
        classification,
        n: nf.format(s.occurrences),
      }),
    };
  });
  const selfUrl = `${SITE}${FEED_PATHS[lang].species}`;
  return renderAtom({
    id: selfUrl,
    title: labels.species_title,
    subtitle: labels.species_subtitle,
    selfUrl,
    alternateUrl: `${SITE}${SPECIES_ROUTE[lang]}`,
    lang,
    updated,
    entries,
  });
}

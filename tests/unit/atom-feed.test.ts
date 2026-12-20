// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';
import {
  buildObservationFeed,
  buildSpeciesFeed,
  imageAllowed,
  rfc3339,
  xmlEscape,
  type FeedLabels,
  type FeedObservationRow,
  type FeedSpecies,
} from '../../src/lib/atom-feed';
import { snapshot } from '../../src/data/species';

const NOW = '2026-12-20T00:00:00.000Z';
const L = en.feeds as FeedLabels;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function parse(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.getElementsByTagName('parsererror').length).toBe(0);
  expect(doc.documentElement.namespaceURI).toBe('http://www.w3.org/2005/Atom');
  return doc;
}

function text(node: Document | Element, tag: string): string[] {
  return Array.from(node.getElementsByTagName(tag)).map((n) => n.textContent ?? '');
}

function row(over: Partial<FeedObservationRow> = {}): FeedObservationRow {
  return {
    id: '11111111-2222-3333-4444-555555555555',
    observed_at: '2026-12-01T15:30:00Z',
    created_at: '2026-12-02T10:00:00Z',
    updated_at: '2026-12-03T10:00:00Z',
    state_province: 'Oaxaca',
    obscure_level: 'none',
    content_sensitive: false,
    vital_status: 'alive',
    license: 'CC BY 4.0',
    identifications: [
      { scientific_name: 'Quercus rugosa', is_primary: true, taxa: { common_name_en: 'Netleaf oak', common_name_es: 'Encino' } },
    ],
    media_files: [
      { url: 'https://media.rastrum.org/a.jpg', thumbnail_url: 'https://media.rastrum.org/a-thumb.jpg', is_primary: true, media_type: 'photo', deleted_at: null },
    ],
    ...over,
  };
}

describe('xmlEscape / rfc3339', () => {
  it('escapes markup and drops XML-invalid control characters', () => {
    expect(xmlEscape(`<a href="x">Tom & 'Jerry'</a>\u0001`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;');
  });
  it('normalises to UTC and falls back on garbage', () => {
    expect(rfc3339('2026-12-01T09:30:00-06:00', NOW)).toBe('2026-12-01T15:30:00.000Z');
    expect(rfc3339('not a date', NOW)).toBe(NOW);
    expect(rfc3339(null, NOW)).toBe(NOW);
  });
});

describe('buildObservationFeed', () => {
  it('empty input yields a valid feed with an <updated>', () => {
    const doc = parse(buildObservationFeed([], 'en', L, NOW));
    expect(text(doc, 'updated')).toEqual([NOW]);
    expect(doc.getElementsByTagName('entry').length).toBe(0);
    expect(text(doc, 'id')[0]).toBe('https://rastrum.org/en/feed/observations.xml');
  });

  it('entries carry id/updated/link/title/summary and the locale-neutral share URL', () => {
    const doc = parse(buildObservationFeed([row()], 'es', es.feeds as FeedLabels, NOW));
    const entry = doc.getElementsByTagName('entry')[0];
    expect(text(entry, 'id')[0]).toBe('tag:rastrum.org,2026:es:observation:11111111-2222-3333-4444-555555555555');
    expect(text(entry, 'title')[0]).toBe('Encino (Quercus rugosa)');
    expect(text(entry, 'updated')[0]).toMatch(RFC3339);
    expect(text(entry, 'summary')[0]).toContain('Oaxaca');
    const link = entry.getElementsByTagName('link')[0];
    expect(link.getAttribute('href')).toBe('https://rastrum.org/share/obs/?id=11111111-2222-3333-4444-555555555555');
    expect(text(doc, 'updated')[0]).toBe('2026-12-03T10:00:00.000Z');
  });

  it('escapes user-controlled text so the feed stays well-formed', () => {
    const xml = buildObservationFeed(
      [row({ state_province: '<script>&"', identifications: [{ scientific_name: 'A & <b>', is_primary: true, taxa: null }] })],
      'en', L, NOW,
    );
    expect(xml).not.toContain('<script>');
    const doc = parse(xml);
    expect(text(doc.getElementsByTagName('entry')[0], 'title')[0]).toBe('A & <b>');
  });

  it('never contains coordinates, even when a row carries them', () => {
    const leaky = { ...row({ obscure_level: '5km' }), location: 'POINT(-96.7236 17.0606)', lat: 17.0606, lng: -96.7236, location_public: { coordinates: [-96.72, 17.06] } } as unknown as FeedObservationRow;
    const xml = buildObservationFeed([leaky], 'en', L, NOW);
    expect(xml).not.toMatch(/17\.06|96\.72|POINT|georss|geo:/);
  });

  it('withholds the region when obscure_level is full', () => {
    const xml = buildObservationFeed([row({ obscure_level: 'full' })], 'en', L, NOW);
    expect(xml).not.toContain('Oaxaca');
  });

  it('includes an image for ordinary observations', () => {
    const xml = buildObservationFeed([row()], 'en', L, NOW);
    expect(xml).toContain('https://media.rastrum.org/a-thumb.jpg');
  });

  it.each([
    ['content_sensitive', { content_sensitive: true }],
    ['dead organism', { vital_status: 'dead' }],
  ])('no image for %s', (_label, over) => {
    const xml = buildObservationFeed([row(over as Partial<FeedObservationRow>)], 'en', L, NOW);
    expect(xml).not.toContain('media.rastrum.org');
    expect(xml).not.toContain('<content');
    expect(xml).not.toContain('enclosure');
    parse(xml);
  });

  it('imageAllowed truth table', () => {
    expect(imageAllowed({ content_sensitive: false, vital_status: 'injured' })).toBe(true);
    expect(imageAllowed({ content_sensitive: null, vital_status: null })).toBe(true);
    expect(imageAllowed({ content_sensitive: true, vital_status: 'alive' })).toBe(false);
    expect(imageAllowed({ content_sensitive: false, vital_status: 'dead' })).toBe(false);
  });

  it('skips deleted and non-photo media, and unidentified rows get a label', () => {
    const xml = buildObservationFeed([row({
      identifications: [],
      media_files: [
        { url: 'https://media.rastrum.org/gone.jpg', thumbnail_url: null, is_primary: true, media_type: 'photo', deleted_at: '2026-12-04T00:00:00Z' },
        { url: 'https://media.rastrum.org/call.m4a', thumbnail_url: null, is_primary: false, media_type: 'audio', deleted_at: null },
      ],
    })], 'en', L, NOW);
    expect(xml).not.toContain('gone.jpg');
    expect(xml).not.toContain('call.m4a');
    expect(xml).toContain(L.unidentified);
  });
});

describe('buildSpeciesFeed', () => {
  const sp = (key: number, name: string, occ: number, enName: string | null): FeedSpecies => ({
    key, scientificName: name, slug: name.toLowerCase().replace(/ /g, '-'), family: 'Fam', order: 'Ord', occurrences: occ,
    vernacular: { en: enName ? { name: enName } : null, es: null },
  });

  it('orders by occurrences, skips species without a name in the language, links to the locale page', () => {
    const doc = parse(buildSpeciesFeed([sp(1, 'B b', 10, 'Bee'), sp(2, 'A a', 99, 'Ay'), sp(3, 'C c', 500, null)], '2026-12-20T02:30:34.270Z', 'en', L, NOW));
    const entries = Array.from(doc.getElementsByTagName('entry'));
    expect(entries.map((e) => text(e, 'title')[0])).toEqual(['Ay (A a)', 'Bee (B b)']);
    expect(entries[0].getElementsByTagName('link')[0].getAttribute('href')).toBe('https://rastrum.org/en/species/a-a/');
    expect(text(doc, 'updated')[0]).toBe('2026-12-20T02:30:34.270Z');
  });

  it('builds valid, capped feeds from the committed snapshot in both languages', () => {
    for (const lang of ['en', 'es'] as const) {
      const labels = (lang === 'en' ? en.feeds : es.feeds) as FeedLabels;
      const doc = parse(buildSpeciesFeed(snapshot.species, snapshot.generatedAt, lang, labels, NOW));
      const n = doc.getElementsByTagName('entry').length;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(100);
    }
  });
});

describe('feeds i18n parity', () => {
  it('EN and ES define the same feed keys', () => {
    expect(Object.keys(es.feeds).sort()).toEqual(Object.keys(en.feeds).sort());
  });
});

/**
 * The Darwin Core Archive that export-dwca serves, built from fixtures with
 * the real builder (./dwca re-exports supabase/functions/export-dwca/archive.ts)
 * and checked against its own meta.xml and GBIF's rules (docs/gbif-ipt.md):
 * what is left out, licences, generalized points, names and eml.xml.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  buildArchive,
  CELL_DEG,
  EML_NAMESPACE,
  EML_SCHEMA,
  LICENCES,
  OWNER_FIELDS,
  type Archive,
  type SourceMedia,
  type SourceObservation,
} from './dwca';

// public_point('none', POINT(-99.1 19.4)) and public_point('0.1deg', POINT(-99.13 19.43)) as PostGIS returns them.
const PRECISE = '0101000020E61000006666666666C658C06666666666663340';
const CELL_01 = 'SRID=4326;POINT(-99.15 19.45)';

const person = (username: string, extra: Record<string, unknown> = {}) => ({
  username, display_name: `Real Name of ${username}`, profile_public: true, profile_privacy: { profile: 'public' }, ...extra,
});

function obs(id: string, over: Partial<SourceObservation> = {}): SourceObservation {
  return {
    id, observed_at: '2026-05-01T12:00:00Z', accuracy_m: 8, obscure_level: 'none',
    location_public: PRECISE, sync_status: 'synced', hidden: false,
    state_province: 'Ciudad de México', country_code: 'MX', habitat: 'forest_pine_oak',
    establishment_means: 'wild', vital_status: 'alive', life_stage: 'adult',
    license: null, observer_id: `u-${id}`,
    taxa: { kingdom: 'Plantae', scientific_name: 'Quercus rugosa', taxon_rank: 'species' },
    identifications: [{ scientific_name: 'Quercus rugosa', confidence: 0.92, source: 'human', is_primary: true, validator: person('beto') }],
    users: { ...person('ana'), observer_license: 'CC BY 4.0' },
    ...over,
  };
}

const FIXTURES: SourceObservation[] = [
  obs('11111111-1111-4111-8111-111111111111'),
  obs('22222222-2222-4222-8222-222222222222', {
    obscure_level: '0.1deg', location_public: CELL_01, license: 'CC BY-NC 4.0', observed_at: '2026-03-02T08:00:00Z',
    taxa: { kingdom: 'Animalia', scientific_name: 'Ambystoma mexicanum', taxon_rank: 'species' },
    identifications: [{ scientific_name: 'Ambystoma mexicanum', confidence: 0.6, source: 'human', is_primary: true, validator: null }],
  }),
  obs('33333333-3333-4333-8333-333333333333', {
    location_public: null, license: 'CC0', vital_status: 'dead', establishment_means: 'cultivated', observed_at: '2026-07-09T10:00:00Z',
    taxa: { kingdom: 'Plantae', scientific_name: 'Quercus', taxon_rank: 'genus' },
    identifications: [{ scientific_name: 'Quercus', confidence: 0.81, source: 'plantnet', is_primary: true }],
  }),
  obs('44444444-4444-4444-8444-444444444444', {
    identifications: [{ scientific_name: 'Quercus rugosa', confidence: 0.9, source: 'human', is_primary: true, validator: person('secret', { profile_public: false }) }],
  }),
  // A profile shown to signed-in people only: the observation is public, the person is not named.
  obs('55555555-5555-4555-8555-555555555555', { users: { ...person('signedonly', { profile_privacy: { profile: 'signed_in' } }), observer_license: 'CC BY 4.0' } }),
  // Not shown to the public on the site, so never in the archive:
  obs('aaaaaaaa-0000-4000-8000-00000000000f', { obscure_level: 'full', location_public: null }),
  obs('aaaaaaaa-0000-4000-8000-0000000000f2', { obscure_level: 'full', location_public: CELL_01 }), // even with a point
  obs('aaaaaaaa-0000-4000-8000-0000000000c0', { obscure_level: '5km', location_public: null }),
  obs('aaaaaaaa-0000-4000-8000-0000000000a1', { users: { ...person('quiet', { profile_public: false }), observer_license: 'CC0' } }),
  obs('aaaaaaaa-0000-4000-8000-0000000000a2', { users: { ...person('quiet2', { profile_privacy: { profile: 'private' } }), observer_license: 'CC0' } }),
  obs('aaaaaaaa-0000-4000-8000-0000000000b1', { hidden: true }),
  obs('aaaaaaaa-0000-4000-8000-0000000000b2', { sync_status: 'pending' }),
];
const PUBLISHED = FIXTURES.slice(0, 5).map((o) => o.id);
const LEFT_OUT = FIXTURES.slice(5).map((o) => o.id);

const MEDIA: SourceMedia[] = [
  { observation_id: PUBLISHED[0], url: 'https://media.rastrum.org/observations/1/a.jpg', mime_type: 'image/jpeg', media_type: 'photo', created_at: '2026-05-01T12:01:00Z' },
  { observation_id: PUBLISHED[1], url: 'https://media.rastrum.org/observations/2/a.m4a', mime_type: 'audio/mp4', media_type: 'audio', created_at: '2026-03-02T08:01:00Z' },
  { observation_id: LEFT_OUT[0], url: 'https://media.rastrum.org/observations/f/a.jpg', mime_type: 'image/jpeg', media_type: 'photo', created_at: '2026-05-01T12:01:00Z' },
];

const build = (over: Partial<Parameters<typeof buildArchive>[0]> = {}): Archive =>
  buildArchive({ observations: FIXTURES, media: MEDIA, requestedLicence: 'CC0', packageId: 'pkg-1', pubDate: '2026-12-22', ...over });

const file = (a: Archive, name: string) => a.files.find((f) => f.name === name)?.content ?? '';

function table(tsv: string): { header: string[]; rows: Record<string, string>[]; widths: number[] } {
  const [head, ...lines] = tsv.replace(/\n$/, '').split('\n');
  const header = head.split('\t');
  const cells = lines.map((l) => l.split('\t'));
  return { header, widths: cells.map((c) => c.length), rows: cells.map((c) => Object.fromEntries(header.map((h, i) => [h, c[i]]))) };
}

/** <field index term> pairs of one <core> / <extension> block of meta.xml. */
function metaBlock(meta: string, tag: 'core' | 'extension') {
  const block = meta.match(new RegExp(`<${tag}[\\s\\S]*?</${tag}>`))?.[0] ?? '';
  return {
    rowType: block.match(/rowType="([^"]+)"/)?.[1],
    location: block.match(/<location>([^<]+)<\/location>/)?.[1],
    idIndex: block.match(/<(?:id|coreid) index="(\d+)"\/>/)?.[1],
    ignoreHeader: block.match(/ignoreHeaderLines="(\d+)"/)?.[1],
    fields: [...block.matchAll(/<field index="(\d+)" term="([^"]+)"\/>/g)].map((m) => ({ index: Number(m[1]), term: m[2] })),
  };
}

/** Names of the direct children of the first <tag> element, in order. */
function childTags(xml: string, tag: string): string[] {
  const body = xml.slice(xml.indexOf(`<${tag}>`) + tag.length + 2, xml.lastIndexOf(`</${tag}>`));
  const names: string[] = [];
  let depth = 0;
  for (const m of body.matchAll(/<(\/?)([A-Za-z:]+)[^>]*?(\/?)>/g)) {
    if (m[1]) depth--;
    else {
      if (depth === 0) names.push(m[2]);
      if (!m[3]) depth++;
    }
  }
  return names;
}

describe('the archive matches its own meta.xml', () => {
  const a = build();
  const meta = file(a, 'meta.xml');

  it('has the files meta.xml names, and only those', () => {
    expect(a.files.map((f) => f.name).sort()).toEqual(['eml.xml', 'meta.xml', 'multimedia.txt', 'occurrence.txt']);
    expect(meta).toContain('metadata="eml.xml"');
    expect(metaBlock(meta, 'core').location).toBe('occurrence.txt');
    expect(metaBlock(meta, 'extension').location).toBe('multimedia.txt');
  });

  it.each([
    ['core', 'occurrence.txt', 'http://rs.tdwg.org/dwc/terms/Occurrence'],
    ['extension', 'multimedia.txt', 'http://rs.gbif.org/terms/1.0/Multimedia'],
  ] as const)('%s: every column is mapped to the term its header names, at its index', (tag, name, rowType) => {
    const m = metaBlock(meta, tag);
    const t = table(file(a, name));
    expect(m.rowType).toBe(rowType);
    expect(m.ignoreHeader).toBe('1');
    expect(m.idIndex).toBe('0');
    for (const f of m.fields) expect(f.term.split('/').pop()).toBe(t.header[f.index]);
    const mapped = new Set(m.fields.map((f) => f.index));
    t.header.forEach((h, i) => { if (i > 0 || tag === 'core') expect(mapped.has(i), `${h} unmapped`).toBe(true); });
    expect(new Set(t.widths)).toEqual(new Set([t.header.length]));
  });

  it('the core id is occurrenceID, and the extension points at it', () => {
    const occ = table(file(a, 'occurrence.txt'));
    expect(occ.header[0]).toBe('occurrenceID');
    const ids = new Set(occ.rows.map((r) => r.occurrenceID));
    for (const r of table(file(a, 'multimedia.txt')).rows) expect(ids.has(r.coreId)).toBe(true);
  });

  it('builds the same files twice', () => {
    expect(build().files).toEqual(a.files);
  });
});

describe('what goes in: what the site shows the public', () => {
  const a = build();
  const occ = table(file(a, 'occurrence.txt'));

  it('publishes the visible observations and nothing else', () => {
    expect(occ.rows.map((r) => r.occurrenceID)).toEqual(PUBLISHED);
    expect(a.records).toBe(PUBLISHED.length);
    const all = a.files.map((f) => f.content).join('\n');
    for (const id of LEFT_OUT) expect(all).not.toContain(id);
  });

  it('carries media only of published records', () => {
    expect(table(file(a, 'multimedia.txt')).rows.map((r) => r.coreId)).toEqual(PUBLISHED.slice(0, 2));
    expect(a.multimedia).toBe(2);
  });

  it('counts records per observer for the export log', () => {
    expect([...a.observers.values()].reduce((x, y) => x + y, 0)).toBe(PUBLISHED.length);
  });

  it('a bbox keeps only records whose published point is inside it', () => {
    const b = build({ bbox: [-99.12, 19.3, -99.0, 19.42] });
    expect(table(file(b, 'occurrence.txt')).rows.map((r) => r.occurrenceID)).toEqual([PUBLISHED[0], PUBLISHED[3], PUBLISHED[4]]);
  });
});

describe('GBIF rules for each record', () => {
  const occ = table(file(build(), 'occurrence.txt')).rows;
  const byId = Object.fromEntries(occ.map((r) => [r.occurrenceID, r]));

  it('occurrenceID is the observation uuid, unique, with its page in references', () => {
    expect(new Set(occ.map((r) => r.occurrenceID)).size).toBe(occ.length);
    for (const r of occ) {
      expect(r.occurrenceID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(r.references).toBe(`https://rastrum.org/share/obs/?id=${r.occurrenceID}`);
    }
  });

  it('has the required and strongly recommended terms', () => {
    for (const r of occ) {
      for (const k of ['occurrenceID', 'basisOfRecord', 'eventDate', 'scientificName', 'kingdom', 'license']) expect(r[k], k).not.toBe('');
      expect(r.basisOfRecord).toBe('HumanObservation');
      expect(r.occurrenceStatus).toBe('present');
    }
  });

  it('licence is a Creative Commons URI GBIF accepts', () => {
    const uris = Object.values(LICENCES).map((l) => l.uri);
    for (const r of occ) expect(uris).toContain(r.license);
    expect(byId[PUBLISHED[0]].license).toBe(LICENCES['CC BY 4.0'].uri); // observer default
    expect(byId[PUBLISHED[1]].license).toBe(LICENCES['CC BY-NC 4.0'].uri); // the observation's own
  });

  it('an unobscured point is exact, with its GPS accuracy and nothing withheld', () => {
    const r = byId[PUBLISHED[0]];
    expect(Number(r.decimalLatitude)).toBeCloseTo(19.4, 9);
    expect(r.coordinateUncertaintyInMeters).toBe('8');
    expect(r.informationWithheld).toBe('');
    expect(r.dataGeneralizations).toBe('');
  });

  it('an obscured point is the public cell centre, its uncertainty covers the cell, and it says so', () => {
    const r = byId[PUBLISHED[1]];
    expect(Number(r.decimalLatitude)).toBe(19.45);
    expect(Number(r.decimalLongitude)).toBe(-99.15);
    expect(Number(r.coordinateUncertaintyInMeters)).toBeGreaterThanOrEqual((CELL_DEG['0.1deg'] * 111_320 * Math.SQRT2) / 2);
    expect(r.informationWithheld).toMatch(/withheld/);
    expect(r.dataGeneralizations).toMatch(/0\.1 degree grid cell/);
  });

  it('a record without a location has empty coordinates, never 0,0', () => {
    const r = byId[PUBLISHED[2]];
    expect([r.decimalLatitude, r.decimalLongitude, r.geodeticDatum, r.coordinateUncertaintyInMeters]).toEqual(['', '', '', '']);
    for (const x of occ) expect(`${x.decimalLatitude},${x.decimalLongitude}`).not.toBe('0,0');
  });

  it('names people by username only, never by their real name or a private profile', () => {
    const all = build().files.map((f) => f.content).join('\n');
    expect(all).not.toMatch(/Real Name of/);
    expect(all).not.toContain('secret');
    expect(all).not.toContain('signedonly');
    expect(byId[PUBLISHED[4]].recordedBy).toBe('');
    expect(byId[PUBLISHED[4]].rightsHolder).toBe('');
    expect(byId[PUBLISHED[0]].recordedBy).toBe('ana');
    expect(byId[PUBLISHED[0]].rightsHolder).toBe('ana');
    expect(byId[PUBLISHED[0]].identifiedBy).toBe('beto');
    expect(byId[PUBLISHED[1]].identifiedBy).toBe('ana'); // no validator: the observer
    expect(byId[PUBLISHED[2]].identifiedBy).toMatch(/Pl@ntNet \(automated/);
    expect(byId[PUBLISHED[3]].identifiedBy).toBe('');
  });

  it('taxonRank is the rank of the published name, and the vocabularies are DwC values', () => {
    expect(byId[PUBLISHED[0]].taxonRank).toBe('species');
    expect(byId[PUBLISHED[2]].taxonRank).toBe('genus');
    expect(byId[PUBLISHED[2]].vitality).toBe('dead');
    expect(byId[PUBLISHED[2]].degreeOfEstablishment).toBe('cultivated');
    expect(byId[PUBLISHED[0]].degreeOfEstablishment).toBe('');
    expect(byId[PUBLISHED[1]].identificationQualifier).toBe('cf.');
    expect(byId[PUBLISHED[0]].countryCode).toBe('MX');
    expect(byId[PUBLISHED[1]].countryCode).toBe(''); // derived from the exact point, so not for an obscured one
  });
});

describe('dataset licence', () => {
  it('is the strictest of the records and the one asked for', () => {
    const a = build();
    expect(a.datasetLicence).toBe('CC BY-NC 4.0');
    expect(file(a, 'eml.xml')).toContain(`<ulink url="${LICENCES['CC BY-NC 4.0'].uri}">`);
    const onlyCc0 = build({ observations: [FIXTURES[2]], requestedLicence: 'CC0' });
    expect(onlyCc0.datasetLicence).toBe('CC0');
    expect(file(onlyCc0, 'eml.xml')).toContain('the publisher has waived all rights');
    expect(build({ observations: [FIXTURES[2]], requestedLicence: 'CC BY 4.0' }).datasetLicence).toBe('CC BY 4.0');
  });
});

describe('eml.xml', () => {
  const eml = file(build(), 'eml.xml');

  it('uses the GBIF Metadata Profile namespace and schema', () => {
    expect(eml).toContain(`xmlns:eml="${EML_NAMESPACE}"`);
    expect(EML_NAMESPACE).toBe('eml://ecoinformatics.org/eml-2.1.1');
    expect(eml).toContain(`xsi:schemaLocation="${EML_NAMESPACE} ${EML_SCHEMA}"`);
    expect(eml).toMatch(/packageId="pkg-1" system="[^"]+" scope="system"/);
  });

  it('has the profile’s required elements, in the order its schema demands', () => {
    const order = ['title', 'creator', 'metadataProvider', 'associatedParty', 'pubDate', 'language', 'abstract',
      'keywordSet', 'additionalInfo', 'intellectualRights', 'distribution', 'coverage', 'purpose', 'maintenance',
      'contact', 'methods', 'project'];
    const children = childTags(eml, 'dataset');
    for (const required of ['title', 'creator', 'pubDate', 'abstract', 'contact']) expect(children).toContain(required);
    const positions = children.map((c) => order.indexOf(c));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
  });

  it('coverage is computed from the published records', () => {
    expect(eml).toMatch(/<westBoundingCoordinate>-99\.15<\/westBoundingCoordinate>/);
    expect(eml).toMatch(/<northBoundingCoordinate>19\.45<\/northBoundingCoordinate>/);
    expect(eml).toContain('<beginDate><calendarDate>2026-03-02</calendarDate></beginDate>');
    expect(eml).toContain('<endDate><calendarDate>2026-07-09</calendarDate></endDate>');
    expect(eml).toContain('<taxonRankValue>Animalia</taxonRankValue>');
    expect(eml).toContain('<taxonRankValue>Plantae</taxonRankValue>');
  });

  it('declares the dataset type and describes the method', () => {
    expect(eml).toContain('<keyword>Occurrence</keyword>');
    expect(childTags(eml, 'methods').length).toBeGreaterThan(0);
  });

  it('every value only the owner can confirm is on the runbook checklist', () => {
    const doc = readFileSync('docs/gbif-ipt.md', 'utf8');
    const at = doc.indexOf('## Before the first publication');
    expect(at).toBeGreaterThanOrEqual(0);
    const checklist = doc.slice(at);
    for (const f of OWNER_FIELDS) expect(checklist, f).toContain(`\`${f}\``);
  });
});

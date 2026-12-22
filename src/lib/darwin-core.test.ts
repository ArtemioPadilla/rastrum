/**
 * The export page's CSV: the same rows as the GBIF archive, public points
 * by default, the owner's exact points only when asked for and then stated
 * as exact, and empty cells (never 0,0) where there is no location.
 */
import { describe, it, expect } from 'vitest';
import { unparse } from 'papaparse';
import { toDwCRecord, toCSV, toCsvSnib, SNIB_COLUMNS, CONANP_COLUMNS, DWC_COLUMNS, type DwCInput } from './darwin-core';
import { LICENCES, OCCURRENCE_COLUMNS } from './dwca';

const baseInput: DwCInput = {
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  observed_at: '2026-04-24T17:30:00Z',
  accuracy_m: 8,
  obscure_level: 'none',
  location_public: 'SRID=4326;POINT(-96.72 17.06)',
  state_province: 'Oaxaca',
  habitat: 'forest_pine_oak',
  license: null,
  observer_id: 'u-1',
  vital_status: 'injured',
  taxa: { kingdom: 'Plantae', scientific_name: 'Quercus rugosa', taxon_rank: 'species' },
  identifications: [{ scientific_name: 'Quercus rugosa', confidence: 0.92, source: 'plantnet', is_primary: true }],
  users: { username: 'mhdz', profile_public: true, profile_privacy: {}, observer_license: 'CC BY 4.0' },
};

// A protected species: the public point is the 0.1° cell centre, the exact one is the observer's.
const sensitive: DwCInput = {
  ...baseInput,
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001',
  obscure_level: '0.1deg',
  location_public: 'SRID=4326;POINT(-96.75 17.05)',
  exact: { lat: 17.0612, lng: -96.7234 },
};

describe('toDwCRecord', () => {
  it('maps an unobscured observation like the archive does', () => {
    const r = toDwCRecord(baseInput);
    expect(r.occurrenceID).toBe(baseInput.id);
    expect(r.references).toBe(`https://rastrum.org/share/obs/?id=${baseInput.id}`);
    expect(r.decimalLatitude).toBeCloseTo(17.06, 9);
    expect(r.coordinateUncertaintyInMeters).toBe(8);
    expect(r.informationWithheld).toBe('');
    expect(r.habitat).toBe('forest pine oak');
    expect(r.identifiedBy).toMatch(/^Pl@ntNet/);
    expect(r.recordedBy).toBe('mhdz');
    expect(r.rightsHolder).toBe('mhdz');
    expect(r.license).toBe(LICENCES['CC BY 4.0'].uri);
    expect(r.occurrenceStatus).toBe('present');
    expect(r.vitality).toBe('alive');
    expect(r.taxonRank).toBe('species');
  });

  it('flags low-confidence IDs with cf.', () => {
    const r = toDwCRecord({ ...baseInput, identifications: [{ ...baseInput.identifications[0], confidence: 0.5 }] });
    expect(r.identificationQualifier).toBe('cf.');
  });

  it('a protected species gets its public point by default, and says it is generalized', () => {
    const r = toDwCRecord(sensitive);
    expect(r.decimalLatitude).toBe(17.05);
    expect(r.decimalLongitude).toBe(-96.75);
    expect(Number(r.coordinateUncertaintyInMeters)).toBeGreaterThan(7000);
    expect(r.dataGeneralizations).toMatch(/0\.1 degree grid cell/);
    expect(r.informationWithheld).toMatch(/withheld/);
  });

  it('asked for, it gets the exact point, stated as exact', () => {
    const r = toDwCRecord(sensitive, true);
    expect(r.decimalLatitude).toBe(17.0612);
    expect(r.decimalLongitude).toBe(-96.7234);
    expect(r.coordinateUncertaintyInMeters).toBe(8);
    expect(r.dataGeneralizations).toBe('');
    expect(r.informationWithheld).toBe('');
    expect(r.geodeticDatum).toBe('EPSG:4326');
  });

  it('a full-obscured observation has no point unless asked for', () => {
    const full = { ...sensitive, obscure_level: 'full' as const, location_public: null };
    expect(toDwCRecord(full).decimalLatitude).toBe('');
    expect(toDwCRecord(full).informationWithheld).toMatch(/withheld/);
    expect(toDwCRecord(full, true).decimalLatitude).toBe(17.0612);
  });

  it('no location is empty cells, never 0,0, in either mode', () => {
    const none = { ...baseInput, location_public: null };
    for (const r of [toDwCRecord(none), toDwCRecord({ ...sensitive, location_public: null, exact: null }, true)]) {
      expect([r.decimalLatitude, r.decimalLongitude, r.geodeticDatum, r.coordinateUncertaintyInMeters]).toEqual(['', '', '', '']);
    }
  });

  it('the owner is named in their own file, whatever their profile privacy; other people as in the archive', () => {
    const human = [{ scientific_name: 'Quercus rugosa', confidence: 0.9, source: 'human', is_primary: true, validator: null }];
    const r = toDwCRecord({ ...baseInput, identifications: human, users: { ...baseInput.users!, profile_public: false } });
    expect(r.recordedBy).toBe('mhdz');
    expect(r.rightsHolder).toBe('mhdz');
    expect(r.identifiedBy).toBe('mhdz');
    const other = [{ ...human[0], validator: { username: 'priv', profile_public: false } }];
    expect(toDwCRecord({ ...baseInput, identifications: other }).identifiedBy).toBe('');
  });

  it('the observation licence beats the observer default', () => {
    expect(toDwCRecord({ ...baseInput, license: 'CC0' }).license).toBe(LICENCES.CC0.uri);
  });
});

describe('toCSV', () => {
  it('has the archive columns, occurrenceID first', () => {
    const header = toCSV([toDwCRecord(baseInput)]).split(/\r?\n/)[0];
    expect(header.split(',')).toEqual(OCCURRENCE_COLUMNS);
    expect(DWC_COLUMNS[0]).toBe('occurrenceID');
  });

  it('produces one row per record', () => {
    const csv = toCSV([toDwCRecord(baseInput), toDwCRecord({ ...baseInput, id: 'second' })]);
    expect(csv.split(/\r?\n/).filter((l) => l.trim().length > 0).length).toBe(3);
  });

  it('a public-point file never carries an exact sensitive point', () => {
    expect(toCSV([toDwCRecord(sensitive)])).not.toContain('17.0612');
    expect(toCsvSnib([toDwCRecord(sensitive)])).not.toContain('17.0612');
    expect(unparse([toDwCRecord(sensitive, true)])).toContain('17.0612');
  });
});

describe('institutional presets', () => {
  it('SNIB drops fields outside its subset and keeps the generalization terms', () => {
    expect(SNIB_COLUMNS).not.toContain('basisOfRecord');
    expect(SNIB_COLUMNS).toContain('scientificName');
    expect(SNIB_COLUMNS).toContain('dataGeneralizations');
  });

  it('CONANP focuses on protected-area fields', () => {
    expect(CONANP_COLUMNS).toContain('habitat');
    expect(CONANP_COLUMNS).toContain('informationWithheld');
    expect(CONANP_COLUMNS).not.toContain('rightsHolder');
  });

  it('every preset column is an archive column', () => {
    for (const c of [...SNIB_COLUMNS, ...CONANP_COLUMNS]) expect(OCCURRENCE_COLUMNS).toContain(c);
  });
});

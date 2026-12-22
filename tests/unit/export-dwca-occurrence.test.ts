/**
 * export-dwca row rules, and reading the point PostgREST returns.
 *
 * The hex strings are what PostGIS 3.4 itself produced for
 * `to_json(<geography>)`, which is how PostgREST serialises a geography
 * column. The export used to understand only GeoJSON and WKT, read none of
 * them, and so skipped every row.
 */
import { describe, it, expect } from 'vitest';
import { readPoint } from '../../supabase/functions/_shared/geo';
import {
  publicCoordinates,
  exactCoordinates,
  rowLicense,
  licenseUrl,
  licenceCode,
  strictestLicence,
  handle,
  isPrivateProfile,
  identifiedBy,
  taxonRankTerm,
  vitality,
  degreeOfEstablishment,
  lifeStage,
  occurrenceReference,
  LICENCES,
  CELL_DEG,
} from '../../supabase/functions/export-dwca/occurrence';

const GEOG = '0101000020E61000006666666666C658C06666666666663340'; // SRID=4326;POINT(-99.1 19.4)
const GEOG_Z = '01010000A0E61000006666666666C658C06666666666663340000000000080A140'; // with Z 2240
const XDR = '0020000001000010e6c058c666666666664033666666666666'; // big-endian EWKB
const PUBLIC_5KM = '0101000020E610000093405CA839C958C0A1E62410176A3340'; // public_point('5km', (-99.13 19.43))
const LINE = '0102000020E61000000200000000000000000000000000000000000000000000000000F03F000000000000F03F';

describe('readPoint', () => {
  it.each([
    ['EWKB hex of a geography', GEOG],
    ['EWKB hex with a Z value', GEOG_Z],
    ['big-endian EWKB', XDR],
    ['GeoJSON (a geometry column)', { type: 'Point', coordinates: [-99.1, 19.4] }],
    ['EWKT', 'SRID=4326;POINT(-99.1 19.4)'],
  ])('reads %s', (_name, value) => {
    const p = readPoint(value);
    expect(p?.lng).toBeCloseTo(-99.1, 9);
    expect(p?.lat).toBeCloseTo(19.4, 9);
  });

  it.each([null, undefined, '', 'nonsense', LINE, '0101000020E6', { type: 'Polygon', coordinates: [] }])(
    'returns null for %s',
    (value) => {
      expect(readPoint(value)).toBeNull();
    },
  );
});

describe('publicCoordinates', () => {
  it('an unobscured observation exports its point and its GPS accuracy', () => {
    expect(publicCoordinates(GEOG, 'none', 12.4)).toEqual({
      decimalLatitude: expect.closeTo(19.4, 9),
      decimalLongitude: expect.closeTo(-99.1, 9),
      coordinateUncertaintyInMeters: 12,
      dataGeneralizations: '',
      informationWithheld: '',
    });
  });

  it('an obscured observation exports the cell centre, the cell uncertainty and the generalization', () => {
    const c = publicCoordinates(PUBLIC_5KM, '5km', 20);
    expect(c.decimalLatitude).toBeCloseTo(19.414414414414413, 9);
    expect(c.decimalLongitude).toBeCloseTo(-99.14414414414414, 9);
    const halfDiagonal = (CELL_DEG['5km'] * 111_320 * Math.SQRT2) / 2;
    expect(c.coordinateUncertaintyInMeters).toBe(Math.ceil(halfDiagonal + 20));
    expect(c.dataGeneralizations).toMatch(/5 km grid cell/);
    expect(c.informationWithheld).toMatch(/Precise location withheld/);
  });

  it('the default approximate level (1km) exports the 1 km cell centre and about 715 m of uncertainty', () => {
    // public_point('1km', (-99.13 19.43)), from the schema's own function.
    const PUBLIC_1KM = '0101000020E610000081B8507312C858C0EB0653E4B36E3340';
    const c = publicCoordinates(PUBLIC_1KM, '1km', 8);
    expect(c.decimalLatitude).toBeCloseTo(19.43243243243243, 9);
    expect(c.decimalLongitude).toBeCloseTo(-99.12612612612612, 9);
    const halfDiagonal = (CELL_DEG['1km'] * 111_320 * Math.SQRT2) / 2;
    expect(halfDiagonal).toBeGreaterThan(700);
    expect(c.coordinateUncertaintyInMeters).toBe(Math.ceil(halfDiagonal + 8));
    expect(c.dataGeneralizations).toMatch(/1 km grid cell/);
    expect(c.informationWithheld).toMatch(/Precise location withheld/);
  });

  it.each(['0.1deg', '0.2deg'] as const)('%s uncertainty covers the whole cell', (level) => {
    const c = publicCoordinates(GEOG, level, null);
    const cellMetres = CELL_DEG[level] * 111_320;
    expect(c.coordinateUncertaintyInMeters).toBeGreaterThanOrEqual(cellMetres / 2);
    expect(c.dataGeneralizations).toContain(level === '0.1deg' ? '0.1 degree' : '0.2 degree');
  });

  it('a full-obscured observation exports no coordinates, whatever it is given', () => {
    const c = publicCoordinates(GEOG, 'full', 5);
    expect(c.decimalLatitude).toBe('');
    expect(c.decimalLongitude).toBe('');
    expect(c.coordinateUncertaintyInMeters).toBe('');
    expect(c.informationWithheld).toMatch(/Location withheld/);
  });

  it('an obscured observation with no public point yet exports no coordinates', () => {
    const c = publicCoordinates(null, '0.2deg', 5);
    expect(c.decimalLatitude).toBe('');
    expect(c.informationWithheld).not.toBe('');
  });
});

describe('license per record', () => {
  it('prefers the observation, then the observer, then the dataset', () => {
    expect(rowLicense('CC BY-NC 4.0', 'CC0', 'CC0')).toBe('CC BY-NC 4.0');
    expect(rowLicense(null, 'CC BY 4.0', 'CC0')).toBe('CC BY 4.0');
    expect(rowLicense(null, null, 'CC BY 4.0')).toBe('CC BY 4.0');
    expect(rowLicense('nonsense', null, 'CC0')).toBe('CC0');
  });

  it.each([
    ['CC0', 'http://creativecommons.org/publicdomain/zero/1.0/legalcode'],
    ['CC BY 4.0', 'http://creativecommons.org/licenses/by/4.0/legalcode'],
    ['CC BY-NC 4.0', 'http://creativecommons.org/licenses/by-nc/4.0/legalcode'],
  ] as const)('%s is published as the URI the IPT manual gives', (code, url) => {
    expect(licenseUrl(code)).toBe(url);
    expect(LICENCES[code].uri).toBe(url);
  });

  it.each([
    ['CC0', 'CC0'], ['CC0-1.0', 'CC0'], ['https://creativecommons.org/publicdomain/zero/1.0/', 'CC0'],
    ['CC BY 4.0', 'CC BY 4.0'], ['CC-BY-4.0', 'CC BY 4.0'], ['http://creativecommons.org/licenses/by/4.0/legalcode', 'CC BY 4.0'],
    ['CC BY-NC 4.0', 'CC BY-NC 4.0'], ['cc-by-nc-4.0', 'CC BY-NC 4.0'],
    ['GPL', null], ['', null], [null, null],
  ])('reads %s', (value, code) => {
    expect(licenceCode(value)).toBe(code);
  });

  it('the dataset licence is the strictest one', () => {
    expect(strictestLicence([])).toBe('CC0');
    expect(strictestLicence(['CC0', 'CC BY 4.0'])).toBe('CC BY 4.0');
    expect(strictestLicence(['CC BY-NC 4.0', 'CC0', 'CC BY 4.0'])).toBe('CC BY-NC 4.0');
  });
});

describe('people', () => {
  const ana = { username: 'ana', profile_public: true, profile_privacy: { profile: 'public' } };

  it('a private profile is never named', () => {
    expect(handle(ana)).toBe('ana');
    expect(handle({ ...ana, profile_public: false })).toBe('');
    expect(handle({ ...ana, profile_privacy: { profile: 'private' } })).toBe('');
    expect(handle({ ...ana, profile_privacy: { profile: 'signed_in' } })).toBe(''); // the archive is read signed out
    expect(handle({ ...ana, profile_privacy: {} })).toBe(''); // a missing facet reads as signed-in only
    expect(isPrivateProfile({ ...ana, profile_privacy: { profile: 'signed_in' } })).toBe(false);
    expect(handle(null)).toBe('');
    expect(isPrivateProfile(null)).toBe(true);
  });

  it('identifiedBy names a model, else the validator, else the observer', () => {
    expect(identifiedBy('plantnet', null, ana)).toMatch(/^Pl@ntNet/);
    expect(identifiedBy('gemini', null, ana)).toMatch(/automated identification/);
    expect(identifiedBy('some_new_model', null, ana)).toBe('Automated identification');
    expect(identifiedBy('human', { username: 'beto', profile_public: true, profile_privacy: { profile: 'public' } }, ana)).toBe('beto');
    expect(identifiedBy('human', { username: 'beto', profile_public: false }, ana)).toBe('');
    expect(identifiedBy('human', null, ana)).toBe('ana');
    expect(identifiedBy(null, null, ana)).toBe('');
  });
});

describe('vocabularies', () => {
  it.each([['species', 'species'], ['Genus', 'genus'], ['subspecies', ''], [null, '']])('taxonRank %s', (r, v) => {
    expect(taxonRankTerm(r)).toBe(v);
  });
  it.each([['alive', 'alive'], ['injured', 'alive'], ['dead', 'dead'], ['unknown', ''], [null, '']])('vitality %s', (s, v) => {
    expect(vitality(s)).toBe(v);
  });
  it.each([['wild', ''], ['uncertain', ''], ['cultivated', 'cultivated'], ['captive', 'captive']])('degreeOfEstablishment %s', (m, v) => {
    expect(degreeOfEstablishment(m)).toBe(v);
  });
  it('lifeStage drops unknown', () => {
    expect(lifeStage('larva')).toBe('larva');
    expect(lifeStage('unknown')).toBe('');
  });
  it('references is the observation page', () => {
    expect(occurrenceReference('abc')).toBe('https://rastrum.org/share/obs/?id=abc');
  });
});

describe('exactCoordinates', () => {
  it('states an exact point as exact', () => {
    expect(exactCoordinates({ lat: 19.43, lng: -99.13 }, 6.6)).toEqual({
      decimalLatitude: 19.43, decimalLongitude: -99.13, coordinateUncertaintyInMeters: 7,
      dataGeneralizations: '', informationWithheld: '',
    });
    expect(exactCoordinates(null, 5).decimalLatitude).toBe('');
  });
});

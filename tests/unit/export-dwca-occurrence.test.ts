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
  rowLicense,
  licenseUrl,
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
    expect(rowLicense('CC BY-NC 4.0', 'CC0', 'CC0-1.0')).toBe('CC BY-NC 4.0');
    expect(rowLicense(null, 'CC BY 4.0', 'CC0-1.0')).toBe('CC BY 4.0');
    expect(rowLicense(null, null, 'CC0-1.0')).toBe('CC0-1.0');
  });

  it.each([
    ['CC0', 'https://creativecommons.org/publicdomain/zero/1.0/'],
    ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
    ['CC BY-NC 4.0', 'https://creativecommons.org/licenses/by-nc/4.0/'],
  ])('%s is published as its URL', (label, url) => {
    expect(licenseUrl(label)).toBe(url);
  });
});

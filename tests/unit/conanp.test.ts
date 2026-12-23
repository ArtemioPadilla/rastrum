import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { AREAS_FILE, CONANP_PAGE, editionProblem, findShapefile, readEdition, roundCoordinates, shapefileMember } from '../../scripts/lib/conanp';
import { geometryBounds } from '../../src/lib/geo';

// The page's cards as served on 2026-12-22.
const page = readFileSync('tests/fixtures/conanp/shape-2026-12-22.html', 'utf8');

describe('findShapefile', () => {
  it('takes the federal areas, not the voluntary ones listed before them', () => {
    expect(findShapefile(page)).toEqual({
      url: 'https://sig.conanp.gob.mx/storage/descargas/files/shape/232-ANP_ITRF08_19162026.zip',
      label: 'junio 2026',
    });
  });

  it('does not borrow the next card\'s file when its own is gone', () => {
    const gone = page.replace('/storage/descargas/files/shape/232-ANP_ITRF08_19162026.zip', '#');
    expect(gone).not.toBe(page);
    expect(() => findShapefile(gone)).toThrow(/may have changed/);
  });

  it('fails when the card is renamed or the page is an error page', () => {
    expect(() => findShapefile('<h1>Mantenimiento</h1>')).toThrow(/may have changed/);
  });

  it('never follows a link to another site', () => {
    const moved = page.replace('/storage/descargas/files/shape/232', 'https://example.org/232');
    expect(() => findShapefile(moved)).toThrow(/outside sig\.conanp\.gob\.mx/);
    expect(new URL(CONANP_PAGE).protocol).toBe('https:');
  });
});

describe('shapefileMember', () => {
  it('wants exactly one shapefile', () => {
    expect(shapefileMember(['a.dbf', 'a.shp', 'a.shp.xml'])).toBe('a.shp');
    expect(() => shapefileMember(['a.dbf'])).toThrow(/found 0/);
    expect(() => shapefileMember(['a.shp', 'b.shp'])).toThrow(/found 2/);
  });
});

describe('the stored edition', () => {
  const edition = readEdition();
  const lines = gunzipSync(readFileSync(AREAS_FILE)).toString('utf8').trimEnd().split('\n');

  it('holds as many areas as it says, with outlines in Mexico', () => {
    expect(lines[0]).toBe('WKT,ID_ANP,NOMBRE,CAT_MANEJO,ESTADOS');
    expect(lines.length - 1).toBe(edition.areas);
    expect(edition.areas).toBeGreaterThanOrEqual(232);
    for (const line of lines.slice(1)) expect(line).toMatch(/^"(MULTI)?POLYGON \(+-\d{2,3}\.?\d* \d{2}\.?\d*/);
  });

  it('comes from CONANP and says when it was brought', () => {
    expect(new URL(edition.url).host).toBe('sig.conanp.gob.mx');
    expect(edition.fetched).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('asks for a new one only after more than a year', () => {
    const e = { ...edition, fetched: '2026-01-01' };
    expect(editionProblem(e, new Date('2027-02-05T00:00:00Z'))).toBeNull();
    expect(editionProblem(e, new Date('2027-02-06T00:00:00Z'))).toMatch(/fetch-conanp/);
  });
});

describe('roundCoordinates', () => {
  it('rounds the outline and nothing else', () => {
    expect(roundCoordinates('WKT,ID\n"POLYGON ((-87.12345678 20.5,-87.1000000 20.00000049))","A 1.23456789"'))
      .toBe('WKT,ID\n"POLYGON ((-87.123457 20.5,-87.1 20))","A 1.23456789"');
  });
});

describe('geometryBounds', () => {
  it('covers every part of a multipolygon', () => {
    const g = { type: 'MultiPolygon', coordinates: [[[[-98, 20], [-97, 20], [-97, 21], [-98, 20]]], [[[-90, 15], [-89, 15], [-89, 16], [-90, 15]]]] };
    expect(geometryBounds(g)).toEqual([-98, 15, -89, 21]);
    expect(geometryBounds({ type: 'Point', coordinates: [-99, 19] })).toEqual([-99, 19, -99, 19]);
  });
  it('is null without coordinates', () => {
    expect(geometryBounds(null)).toBeNull();
    expect(geometryBounds({ type: 'Polygon', coordinates: [] })).toBeNull();
  });
});

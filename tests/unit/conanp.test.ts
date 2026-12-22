import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CONANP_PAGE, findShapefile, shapefileMember } from '../../scripts/lib/conanp';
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

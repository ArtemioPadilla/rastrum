import { describe, expect, it } from 'vitest';
import listing from '../fixtures/wdpa/archive-listing-Dec2026.json';
import { countryWhere, partArchives, polygonMembers, siteFields } from '../../scripts/lib/wdpa-archive';

describe('partArchives', () => {
  it('returns every part of the real Dec2026 release, in order', () => {
    expect(partArchives(listing.outer)).toEqual([
      'WDPA_Dec2026_Public_shp_0.zip',
      'WDPA_Dec2026_Public_shp_1.zip',
      'WDPA_Dec2026_Public_shp_2.zip',
    ]);
  });

  it('orders numerically, not lexically', () => {
    const names = Array.from({ length: 11 }, (_, i) => `X_shp_${i}.zip`).reverse();
    expect(partArchives(names).at(-1)).toBe('X_shp_10.zip');
  });

  it('fails when parts are missing or there are none', () => {
    expect(() => partArchives(['X_shp_0.zip', 'X_shp_2.zip'])).toThrow(/not contiguous/);
    expect(() => partArchives(['README.txt', 'a.pdf'])).toThrow(/No \*_shp_N\.zip parts/);
  });
});

describe('polygonMembers', () => {
  it('selects only the polygon layer files, .shp first', () => {
    expect(polygonMembers(listing.part)).toEqual([
      'WDPA_Dec2026_Public_shp-polygons.shp',
      'WDPA_Dec2026_Public_shp-polygons.shx',
      'WDPA_Dec2026_Public_shp-polygons.dbf',
      'WDPA_Dec2026_Public_shp-polygons.prj',
      'WDPA_Dec2026_Public_shp-polygons.cpg',
    ]);
  });

  it('fails without exactly one polygon layer or without its .dbf', () => {
    expect(() => polygonMembers(listing.part.filter((e) => !e.includes('polygons')))).toThrow(/found 0/);
    expect(() => polygonMembers([...listing.part, 'other-polygons.shp'])).toThrow(/found 2/);
    expect(() => polygonMembers(listing.part.filter((e) => !e.endsWith('polygons.dbf')))).toThrow(/\.dbf/);
  });
});

describe('countryWhere', () => {
  it('builds the OGR filter and rejects anything but ISO3 codes', () => {
    expect(countryWhere(['MEX'])).toBe("ISO3='MEX'");
    expect(countryWhere(['MEX', 'GTM'])).toBe("ISO3='MEX' OR ISO3='GTM'");
    expect(() => countryWhere(["MEX' OR '1'='1"])).toThrow(/ISO3/);
    expect(() => countryWhere([])).toThrow();
  });
});

describe('siteFields', () => {
  it('reads the Dec2026 schema (SITE_ID) and the old one (WDPAID)', () => {
    expect(siteFields({ SITE_ID: 555705445, SITE_TYPE: 'PA', NAME: ' Tehuacán ', ISO3: 'MEX' })).toEqual({
      id: '555705445',
      name: 'Tehuacán',
      iso3: 'MEX',
    });
    expect(siteFields({ WDPAID: 1, NAME: 'Old', ISO3: 'MEX' })).toEqual({ id: '1', name: 'Old', iso3: 'MEX' });
  });

  it('skips OECMs and rows without an id or a name', () => {
    expect(siteFields({ SITE_ID: 2, SITE_TYPE: 'OECM', NAME: 'x', ISO3: 'MEX' })).toBeNull();
    expect(siteFields({ NAME: 'no id', ISO3: 'MEX' })).toBeNull();
    expect(siteFields({ SITE_ID: 3, SITE_TYPE: 'PA', NAME: ' ', ISO3: 'MEX' })).toBeNull();
  });
});

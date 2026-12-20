import { describe, expect, it } from 'vitest';
import listing from '../fixtures/wdpa/archive-listing-Dec2026.json';
import { classifySite, countryWhere, iso3Codes, partArchives, polygonMembers } from '../../scripts/lib/wdpa-archive';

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
    expect(countryWhere(['MEX'])).toBe("ISO3 LIKE '%MEX%'");
    expect(countryWhere(['MEX', 'GTM'])).toBe("ISO3 LIKE '%MEX%' OR ISO3 LIKE '%GTM%'");
    expect(() => countryWhere(["MEX' OR '1'='1"])).toThrow(/ISO3/);
    expect(() => countryWhere([])).toThrow();
  });
});

describe('iso3Codes', () => {
  it('splits the transboundary list, trimming and upper-casing', () => {
    expect(iso3Codes('MEX')).toEqual(['MEX']);
    expect(iso3Codes('MEX;GTM')).toEqual(['MEX', 'GTM']);
    expect(iso3Codes(' gtm ; MEX ;')).toEqual(['GTM', 'MEX']);
    expect(iso3Codes(undefined)).toEqual([]);
  });
});

describe('classifySite', () => {
  const MEX = ['MEX'];
  const pa = (iso3: string, extra: Record<string, unknown> = {}) => ({
    SITE_ID: 555705445,
    SITE_TYPE: 'PA',
    NAME: ' Tehuacán ',
    ISO3: iso3,
    ...extra,
  });

  it('imports a Mexican PA, read with the Dec2026 schema (SITE_ID)', () => {
    expect(classifySite(pa('MEX'), MEX)).toEqual({
      site: { id: '555705445', name: 'Tehuacán', iso3: 'MEX', transboundary: false },
    });
  });

  it('imports a transboundary PA listing the country anywhere in ISO3, attributed to it', () => {
    for (const iso3 of ['MEX;GTM', 'GTM;MEX', 'BLZ; MEX ;GTM']) {
      expect(classifySite(pa(iso3), MEX)).toEqual({
        site: { id: '555705445', name: 'Tehuacán', iso3: 'MEX', transboundary: true },
      });
    }
  });

  it('drops prefilter false positives: a code that only contains the letters', () => {
    expect(classifySite(pa('XMEXY'), MEX)).toEqual({ skip: 'other_country' });
    expect(classifySite(pa('GTM;BLZ'), MEX)).toEqual({ skip: 'other_country' });
  });

  it('keeps OECMs out, including transboundary ones', () => {
    expect(classifySite(pa('MEX', { SITE_TYPE: 'OECM' }), MEX)).toEqual({ skip: 'oecm' });
    expect(classifySite(pa('MEX;GTM', { SITE_TYPE: 'OECM' }), MEX)).toEqual({ skip: 'oecm' });
  });

  it('reads the old schema (WDPAID, no SITE_TYPE) and skips rows without an id or a name', () => {
    expect(classifySite({ WDPAID: 1, NAME: 'Old', ISO3: 'MEX' }, MEX)).toEqual({
      site: { id: '1', name: 'Old', iso3: 'MEX', transboundary: false },
    });
    expect(classifySite({ NAME: 'no id', ISO3: 'MEX' }, MEX)).toEqual({ skip: 'missing_fields' });
    expect(classifySite(pa('MEX', { NAME: ' ' }), MEX)).toEqual({ skip: 'missing_fields' });
  });
});

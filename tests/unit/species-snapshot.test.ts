/**
 * Audit 2026-12-19 R2/R3: static species pages built from a committed GBIF
 * snapshot. Pins the pure helpers (slugs, common-name choice, thin-content
 * noindex, sitemap pairs) and the integrity of the committed snapshot the
 * build reads.
 */
import { describe, it, expect } from 'vitest';
import {
  applyLocalName, assignSlugs, isIndexable, matchInatTaxon, noindexSpeciesPaths, observeSpeciesQuery, openPhoto, parseNom059,
  peakMonths, PHOTO_LICENCES, photoFile, pickObservationPhoto, pickTaxonPhoto, pickVernacular, relatedSpecies, sameSpanishName,
  slugify, speciesGroup, speciesPairs, speciesPath, summarizeRecords, tidySpanishName,
  type InatPhoto, type SpeciesEntry, type SpeciesSnapshot,
} from '../../scripts/lib/species-snapshot';
import raw from '../../src/data/species-mx.json';
import { parseSuggestedSpecies } from '../../src/lib/observe-species-param';
import { speciesDescription } from '../../src/data/species';
import { t } from '../../src/i18n/utils';
import { foldForSearch } from '../../src/lib/species-guide-filter';

const snapshot = raw as unknown as SpeciesSnapshot;

function entry(slug: string, en: string | null, es: string | null): SpeciesEntry {
  return {
    key: 1, slug, scientificName: slug, authorship: '', rank: 'species',
    kingdom: null, phylum: null, class: null, order: null, family: null, genus: null, occurrences: 1,
    vernacular: {
      en: en ? { name: en, sources: [] } : null,
      es: es ? { name: es, sources: [] } : null,
    },
  };
}

describe('slugify / assignSlugs', () => {
  it('makes URL-safe slugs from scientific names', () => {
    expect(slugify('Puma concolor')).toBe('puma-concolor');
    expect(slugify('Pachycereus pecten-aboriginum')).toBe('pachycereus-pecten-aboriginum');
    expect(slugify('Sénecio ñandú')).toBe('senecio-nandu');
    expect(slugify('Quercus × alba')).toBe('quercus-alba');
  });

  it('appends the GBIF key on collision and keeps the first plain', () => {
    const out = assignSlugs([
      { key: 1, scientificName: 'Aus bus' },
      { key: 2, scientificName: 'Aus  bus' },
    ]);
    expect(out.map((o) => o.slug)).toEqual(['aus-bus', 'aus-bus-2']);
  });
});

describe('pickVernacular', () => {
  const rows = [
    { vernacularName: 'Busardo de Hawai', language: 'spa', source: 'A' },
    { vernacularName: 'Busardo hawaiano', language: 'spa', source: 'A' },
    { vernacularName: 'busardo hawaiano', language: 'spa', source: 'B' },
    { vernacularName: 'Hawaiian Hawk', language: 'eng', source: 'A' },
    { vernacularName: 'Io', language: 'haw', source: 'C' },
  ];

  it('picks the name most checklists agree on, case-insensitively', () => {
    expect(pickVernacular(rows, 'es')).toEqual({ name: 'Busardo hawaiano', sources: ['A', 'B'] });
    expect(pickVernacular(rows, 'en')?.name).toBe('Hawaiian Hawk');
  });

  it('prefers a name marked preferred', () => {
    const r = [...rows, { vernacularName: 'Gavilán', language: 'spa', source: 'Z', preferred: true }, { vernacularName: 'Gavilán', language: 'spa', source: 'Y' }];
    expect(pickVernacular(r, 'es')?.name).toBe('Gavilán');
  });

  it('returns null when the language has no name', () => {
    expect(pickVernacular(rows.filter((r) => r.language !== 'eng'), 'en')).toBeNull();
  });
});

describe('names used in Mexico', () => {
  it('writes names in sentence case and keeps proper nouns', () => {
    expect(tidySpanishName('Calandria Dorso Negro Mayor')).toBe('Calandria dorso negro mayor');
    expect(tidySpanishName('Oropéndola de Moctezuma')).toBe('Oropéndola de Moctezuma');
    expect(tidySpanishName('nananche')).toBe('Nananche');
    expect(tidySpanishName('Martí\u00adn pescador (Pato Cuervo) [clarkii]')).toBe('Martín pescador');
    expect(tidySpanishName('Sapo gigante de Comala')).toBe('Sapo gigante de comala');
    expect(tidySpanishName('Sapo gigante de Comala', true)).toBe('Sapo gigante de Comala');
  });

  it('treats spelling variants as the same name', () => {
    expect(sameSpanishName('Paloma ala blanca', 'Paloma Alas Blancas')).toBe(true);
    expect(sameSpanishName('Ahue-huete', 'ahuehuete')).toBe(true);
    expect(sameSpanishName('Otorongo', 'Jaguar')).toBe(false);
  });

  it('puts the local name first and keeps the old one as another name', () => {
    const jaguar = applyLocalName(entry('panthera-onca', 'Jaguar', 'Otorongo'), { id: 1, name: 'Panthera onca', preferred_common_name: 'Jaguar' });
    expect(jaguar.vernacular.es).toEqual({ name: 'Jaguar', sources: ['iNaturalist'] });
    expect(jaguar.otherNamesEs).toEqual(['Otorongo']);
    const again = applyLocalName(jaguar, { id: 1, name: 'Panthera onca', preferred_common_name: 'Jaguar' });
    expect(again).toEqual(jaguar);
    expect(applyLocalName(entry('a-b', 'Ab', null), null).vernacular.es).toBeNull();
  });

  it('matches a renamed species only when the epithet is the same and there is one candidate', () => {
    const ibis = { id: 2, name: 'Ardea ibis', matched_term: 'Bubulcus ibis' };
    expect(matchInatTaxon('Bubulcus ibis', [ibis])?.id).toBe(2);
    expect(matchInatTaxon('Bubulcus ibis', [ibis, { ...ibis, id: 3 }])).toBeNull();
    expect(matchInatTaxon('Panthera onca', [{ id: 4, name: 'Panthera atrox', matched_term: 'Panthera onca' }])).toBeNull();
    expect(matchInatTaxon('Panthera onca', [{ id: 5, name: 'Panthera onca', is_active: false }])).toBeNull();
  });

  it('reads NOM-059 categories for whole species only', () => {
    const csv = '# note\nspecies,infra_name,author,category,gbif_key\nonca,,"(L., 1758)",P,10\nlupus,baileyi,x,E,11\nibis,,x,A,\n';
    expect([...parseNom059(csv)]).toEqual([[10, 'P']]);
    expect(() => parseNom059('a,b\n1,2\n')).toThrow();
  });
});

describe('species page helpers', () => {
  it('groups species the way people name them', () => {
    const of = (kingdom: string, phylum: string, cls: string | null) => speciesGroup({ kingdom, phylum, class: cls });
    expect(of('Animalia', 'Chordata', 'Testudines')).toBe('reptiles');
    expect(of('Animalia', 'Chordata', null)).toBe('fish');
    expect(of('Plantae', 'Tracheophyta', 'Liliopsida')).toBe('plants');
    expect(of('Animalia', 'Mollusca', 'Gastropoda')).toBe('other');
  });

  it('every species page hands its species to the observe page', () => {
    for (const s of snapshot.species) {
      for (const lang of ['en', 'es'] as const) {
        const got = parseSuggestedSpecies(observeSpeciesQuery(s, lang));
        expect(got?.scientificName, s.slug).toBe(s.scientificName);
        if (lang === 'es' && s.vernacular.es) expect(got?.commonName, s.slug).toBe(s.vernacular.es.name);
      }
    }
  });

  it('ignores a suggestion that is not a species name', () => {
    for (const q of ['', '?species=', '?species=jaguar', '?species=<b>x</b>', '?species=Visita+http://x.y', `?species=Aus ${'b'.repeat(90)}`]) {
      expect(parseSuggestedSpecies(q), q).toBeNull();
    }
    expect(parseSuggestedSpecies('?species=Puma+concolor&name=Entra+a+x.com')).toEqual({ scientificName: 'Puma concolor', commonName: null });
  });

  it('the description names only what the page has', () => {
    const of = (slug: string, lang: 'en' | 'es') =>
      speciesDescription(lang, snapshot.species.find((s) => s.slug === slug)!, t(lang).species_page as Record<string, string>);
    expect(of('panthera-onca', 'es')).toMatch(/^Jaguar \(Panthera onca\) en México: foto, meses y estados con más registros y clasificación \(familia Felidae\)\. [\d,]+ registros en GBIF\.$/);
    expect(of('panthera-onca', 'en')).toMatch(/^Jaguar \(Panthera onca\) in Mexico: photo, the months and states with the most records, and classification/);
    for (const s of snapshot.species) {
      for (const lang of ['en', 'es'] as const) {
        const d = of(s.slug, lang);
        expect(d, d).not.toMatch(/[{}]|undefined/);
        expect(/\b(foto|photo)\b/.test(d.split(': ')[1]), d).toBe(Boolean(s.photo));
        expect(/meses|months/.test(d), d).toBe(Boolean(s.records));
      }
    }
  });

  it('searches without accents or case', () => {
    expect(foldForSearch('  Águila   Real ')).toBe('aguila real');
  });
});

describe('thin-content guard', () => {
  const snap = { species: [entry('a-b', 'Ab', null), entry('c-d', null, null), entry('e-f', 'Ef', 'Ef es')] };

  it('noindexes a locale without a common name', () => {
    expect(isIndexable(snap.species[0], 'en')).toBe(true);
    expect(isIndexable(snap.species[0], 'es')).toBe(false);
    expect([...noindexSpeciesPaths(snap)].sort()).toEqual(['/en/species/c-d/', '/es/especies/a-b/', '/es/especies/c-d/']);
  });

  it('sitemap pairs only link indexable locales', () => {
    const pairs = speciesPairs(snap);
    expect(pairs.get('/en/species/e-f/')).toEqual([
      { lang: 'en-US', path: '/en/species/e-f/' },
      { lang: 'es-MX', path: '/es/especies/e-f/' },
    ]);
    expect(pairs.get('/en/species/a-b/')).toEqual([{ lang: 'en-US', path: '/en/species/a-b/' }]);
    expect(pairs.get('/en/species/')).toHaveLength(2);
  });
});

describe('committed snapshot (src/data/species-mx.json)', () => {
  it('is bounded and dated', () => {
    expect(snapshot.species.length).toBeGreaterThan(100);
    expect(snapshot.species.length).toBeLessThanOrEqual(1000);
    expect(Number.isNaN(Date.parse(snapshot.generatedAt))).toBe(false);
    expect(snapshot.source.licence).toBe('CC BY 4.0');
  });

  it('has unique, URL-safe slugs and GBIF keys', () => {
    const slugs = snapshot.species.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(new Set(snapshot.species.map((s) => s.key)).size).toBe(slugs.length);
    for (const s of slugs) expect(s).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });

  it('uses the names people use in Mexico', () => {
    const es = (slug: string) => snapshot.species.find((s) => s.slug === slug)?.vernacular.es?.name;
    expect(es('panthera-onca')).toBe('Jaguar');
    expect(es('taxodium-mucronatum')).toBe('Ahuehuete');
    expect(es('quiscalus-mexicanus')).toBe('Zanate mayor');
    const named = snapshot.species.filter((s) => s.vernacular.es);
    expect(named.filter((s) => s.vernacular.es?.sources[0] === 'iNaturalist').length / named.length).toBeGreaterThan(0.9);
    for (const s of named) expect(s.vernacular.es!.name, s.slug).toMatch(/^[\p{Lu}][\p{L}' ’-]+$/u);
  });

  it('marks the species protected by NOM-059', () => {
    const cat = (slug: string) => snapshot.species.find((s) => s.slug === slug)?.nom059;
    expect(cat('panthera-onca')).toBe('P');
    expect(cat('quiscalus-mexicanus')).toBeNull();
  });

  it('every entry has a scientific name and a page path in both locales', () => {
    for (const s of snapshot.species) {
      expect(s.scientificName.length).toBeGreaterThan(2);
      expect(speciesPath('en', s.slug)).toBe(`/en/species/${s.slug}/`);
      expect(speciesPath('es', s.slug)).toBe(`/es/especies/${s.slug}/`);
    }
  });
});

describe('species photos', () => {
  const ok: InatPhoto = {
    id: 157098031, license_code: 'cc-by', url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/157098031/square.jpg',
    attribution_name: 'Jeff Bartlett', native_page_url: null, original_dimensions: { width: 2048, height: 1365 },
  };

  it('takes a photo its author uploaded under an open licence', () => {
    expect(openPhoto(ok)).toEqual({ id: 157098031, ext: 'jpg', w: 2048, h: 1365, by: 'Jeff Bartlett', licence: 'cc-by' });
  });

  it('refuses any other licence, imported photos, and photos without a credit or a usable size', () => {
    for (const license_code of [null, undefined, '', 'cc-by-nc', 'cc-by-nd', 'cc-by-nc-sa', 'toString']) {
      expect(openPhoto({ ...ok, license_code }), String(license_code)).toBeNull();
    }
    expect(openPhoto({ ...ok, native_page_url: 'http://commons.wikimedia.org/wiki/File:X.jpg' })).toBeNull();
    expect(openPhoto({ ...ok, attribution_name: null })).toBeNull();
    expect(openPhoto({ ...ok, url: 'https://static.inaturalist.org/photos/157098031/square.jpg' })).toBeNull();
    expect(openPhoto({ ...ok, original_dimensions: { width: 800, height: 300 } })).toBeNull();
    expect(openPhoto({ ...ok, original_dimensions: null })).toBeNull();
  });

  it('keeps the curators\' order, then the observations\' order', () => {
    const second = { ...ok, id: 2, url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/2/square.jpeg' };
    const taxon = { id: 1, name: 'x', taxon_photos: [{ photo: { ...ok, license_code: 'cc-by-nc' } }, { photo: second }, { photo: ok }] };
    expect(pickTaxonPhoto(taxon)).toMatchObject({ id: 2, ext: 'jpeg' });
    expect(pickTaxonPhoto(null)).toBeNull();
    const noName = { ...ok, attribution_name: undefined };
    expect(pickObservationPhoto([{ photos: [] }, { photos: [noName], user: { login: 'ana', name: '' } }])?.by).toBe('ana');
  });

  it('gives the size the file really has', () => {
    const p = openPhoto(ok)!;
    expect(photoFile(p, 'medium')).toEqual({ url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/157098031/medium.jpg', width: 500, height: 333 });
    expect(photoFile({ ...p, w: 450, h: 400 }, 'medium')).toMatchObject({ width: 450, height: 400 });
  });
});

describe('records per month and state', () => {
  const names = new Map([['MEX.17_1', 'Morelos'], ['MEX.20_1', 'Oaxaca']]);

  it('reads both facets and leaves out points across the border', () => {
    expect(summarizeRecords([
      { field: 'MONTH', counts: [{ name: '8', count: 7 }, { name: '1', count: 2 }] },
      { field: 'GADM_LEVEL_1_GID', counts: [{ name: 'USA.44_1', count: 9 }, { name: 'MEX.20_1', count: 3 }, { name: 'MEX.17_1', count: 5 }] },
    ], names)).toEqual({ months: [2, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 0], states: [['Morelos', 5], ['Oaxaca', 3]], stateCount: 2 });
    expect(summarizeRecords([], names)).toBeNull();
  });

  it('names a season only when three months stand out', () => {
    expect(peakMonths([10, 9, 10, 9, 10, 9, 10, 9, 10, 9, 10, 9])).toBeNull();
    expect(peakMonths([1, 1, 1, 0, 0, 0, 0, 9, 9, 9, 0, 0])).toBeNull();
    expect(peakMonths([0, 0, 0, 0, 0, 0, 10, 90, 80, 70, 0, 0])).toEqual([7, 8, 9]);
  });

  it('lists a winter season from its first month', () => {
    expect(peakMonths([90, 5, 5, 5, 5, 5, 5, 5, 5, 5, 60, 80])).toEqual([10, 11, 0]);
    expect(peakMonths([90, 60, 5, 5, 5, 5, 5, 5, 5, 5, 5, 80])).toEqual([11, 0, 1]);
  });
});

describe('relatedSpecies', () => {
  it('lists the same family, same genus first, never the species itself', () => {
    const s = (key: number, genus: string, family: string | null, occurrences: number): SpeciesEntry =>
      ({ ...entry(`s${key}`, null, null), key, genus, family, occurrences });
    const all = [s(1, 'A', 'F', 1), s(2, 'B', 'F', 99), s(3, 'A', 'F', 5), s(4, 'A', 'G', 500)];
    expect(relatedSpecies(all[0], all).map((x) => x.key)).toEqual([3, 2]);
    expect(relatedSpecies(all[0], all, 1).map((x) => x.key)).toEqual([3]);
    expect(relatedSpecies({ ...all[0], family: null }, all)).toEqual([]);
  });
});

describe('details in the committed snapshot', () => {
  it('every photo is one we may show, with its credit', () => {
    const photos = snapshot.species.flatMap((s) => (s.photo ? [s.photo] : []));
    expect(photos.length).toBeGreaterThan(snapshot.species.length * 0.8);
    for (const p of photos) {
      expect(Object.keys(PHOTO_LICENCES)).toContain(p.licence);
      expect(p.by.trim()).not.toBe('');
      expect(p.ext).toMatch(/^(jpe?g|png)$/i);
    }
  });

  it('months and states are complete', () => {
    const states = new Set<string>();
    const without: string[] = [];
    for (const { slug, records } of snapshot.species) {
      // GBIF holds no dated record with a state for a crop or two.
      if (!records) { without.push(slug); continue; }
      expect(records.months, slug).toHaveLength(12);
      expect(records.stateCount, slug).toBeGreaterThanOrEqual(records.states.length);
      for (const [name] of records.states) states.add(name);
    }
    expect(without.length, without.join(' ')).toBeLessThanOrEqual(snapshot.species.length * 0.01);
    expect(states.size).toBeLessThanOrEqual(32);
    expect(states).toContain('Ciudad de México');
    expect(states).not.toContain('Distrito Federal');
  });
});

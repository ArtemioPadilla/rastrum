/**
 * Audit 2026-12-19 R2/R3: static species pages built from a committed GBIF
 * snapshot. Pins the pure helpers (slugs, common-name choice, thin-content
 * noindex, sitemap pairs) and the integrity of the committed snapshot the
 * build reads.
 */
import { describe, it, expect } from 'vitest';
import {
  assignSlugs, isIndexable, noindexSpeciesPaths, pickVernacular, slugify, speciesPairs, speciesPath,
  type SpeciesEntry, type SpeciesSnapshot,
} from '../../scripts/lib/species-snapshot';
import raw from '../../src/data/species-mx.json';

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

  it('every entry has a scientific name and a page path in both locales', () => {
    for (const s of snapshot.species) {
      expect(s.scientificName.length).toBeGreaterThan(2);
      expect(speciesPath('en', s.slug)).toBe(`/en/species/${s.slug}/`);
      expect(speciesPath('es', s.slug)).toBe(`/es/especies/${s.slug}/`);
    }
  });
});

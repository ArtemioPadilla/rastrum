import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import raw from '../../src/data/species-mx.json';
import { snapshot, fill } from '../../src/data/species';
import { NOM059_LISTS, mexicoDay, nom059ListInForce } from '../../src/lib/nom059-list';
import { NOM059_LISTS as SQL_LISTS } from '../../scripts/lib/nom059-sql';
import { parseNom059, type SpeciesSnapshot } from '../../scripts/lib/species-snapshot';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';

const schema = readFileSync('docs/specs/infra/supabase-schema.sql', 'utf8');

describe('the NOM-059 list in force by date', () => {
  it('2019 until 2027-06-18, 2026 from 2027-06-19 (Transitorio PRIMERO)', () => {
    expect(nom059ListInForce('2026-12-22').id).toBe('2019');
    expect(nom059ListInForce('2027-06-18').id).toBe('2019');
    expect(nom059ListInForce('2027-06-19').id).toBe('2026');
    expect(nom059ListInForce('2031-01-01').id).toBe('2026');
  });

  it('counts the day in Mexico City', () => {
    // 05:59 UTC on the 19th is still the 18th in Mexico City (UTC-6).
    expect(mexicoDay(new Date('2027-06-19T05:59:00Z'))).toBe('2027-06-18');
    expect(mexicoDay(new Date('2027-06-19T06:00:00Z'))).toBe('2027-06-19');
  });

  it('the pages, the generator and the database share the same lists and dates', () => {
    expect(NOM059_LISTS.map((l) => [l.source, l.csv])).toEqual(SQL_LISTS.map((l) => [l.source, l.csv]));
    for (const l of NOM059_LISTS) {
      const from = l.from ? `DATE '${l.from}'` : 'NULL';
      const until = l.until ? `DATE '${l.until}'` : 'NULL';
      expect(schema).toMatch(new RegExp(`\\('${l.source}', '[^']+', ${from}, ${until}\\)`));
    }
  });

  it('every list has its names in both languages', () => {
    for (const l of NOM059_LISTS) {
      for (const tr of [en, es]) {
        const names = (tr.nom059_lists as Record<string, Record<string, string>>)[l.id];
        expect(Object.keys(names).sort()).toEqual(['long', 'short', 'source']);
      }
    }
  });

  it('the species-page notice fills in the list name with no braces left', () => {
    for (const tr of [en, es]) {
      const names = (tr.nom059_lists as Record<string, Record<string, string>>);
      for (const l of NOM059_LISTS) {
        const text = fill(tr.species_page.nom059_source, { list: names[l.id].source });
        expect(text).toContain(names[l.id].source);
        expect(text).not.toMatch(/[{}]/);
      }
    }
  });

  it('the species pages show the list in force on the build day (the 2019 one: exactly the snapshot)', () => {
    const list = nom059ListInForce();
    const species = (raw as unknown as SpeciesSnapshot).species;
    const want = list.id === '2019'
      ? species.map((s) => s.nom059 ?? null)
      : (() => { const m = parseNom059(readFileSync(list.csv, 'utf8')); return species.map((s) => m.get(s.key) ?? null); })();
    expect(snapshot.species.map((s) => s.nom059 ?? null)).toEqual(want);
  });
});

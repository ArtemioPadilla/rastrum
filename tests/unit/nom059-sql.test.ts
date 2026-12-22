import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseCsv, renderNom059Block, extractBlock, matchNames, publishedName, NOM059_LISTS,
} from '../../scripts/lib/nom059-sql';

const CSV_PATH = 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv';
const csv = readFileSync(CSV_PATH, 'utf8');
const rows = parseCsv(csv);
const schema = readFileSync('docs/specs/infra/supabase-schema.sql', 'utf8');

describe('nom059 reference list', () => {
  it('the schema block is exactly what the generator renders from the CSV', () => {
    // Regenerate with: npx --yes tsx scripts/generate-nom059-sql.ts
    expect(extractBlock(schema)).toBe(renderNom059Block(
      NOM059_LISTS.map((l) => ({ source: l.source, csv: readFileSync(l.csv, 'utf8') }))));
  });

  it('keeps the provenance header', () => {
    const header = csv.split('\n').filter((l) => l.startsWith('#')).join('\n');
    expect(header).toContain('https://dof.gob.mx/nota_detalle.php?codigo=5578808&fecha=14/11/2019');
    expect(header).toContain('fc829ad3eedef22a46cd80b19855932d6e22cbcd6ed55d343a308bea6abdf558');
    expect(header).toContain('GBIF Backbone Taxonomy');
  });

  it('has every listing of the published table (three with a blank category left out)', () => {
    expect(rows).toHaveLength(2675);
    const byCat = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.category]: (acc[r.category] ?? 0) + 1 }), {});
    expect(byCat).toEqual({ Pr: 1183, A: 910, P: 534, E: 48 });
  });

  // Spot check against the published list.
  it.each([
    ['Ambystoma mexicanum', 'P'], ['Panthera onca', 'P'], ['Ara macao', 'P'],
    ['Ara militaris', 'P'], ['Phocoena sinus', 'P'], ['Canis lupus subsp. baileyi', 'P'],
    ['Ursus americanus', 'P'], ['Crocodylus acutus', 'Pr'], ['Crocodylus moreletii', 'Pr'],
    ['Chelonia mydas', 'P'], ['Dermochelys coriacea', 'P'], ['Lepidochelys olivacea', 'P'],
    ['Pharomachrus mocinno', 'P'], ['Harpia harpyja', 'P'], ['Tapirus bairdii', 'P'],
    ['Leopardus pardalis', 'P'], ['Ateles geoffroyi', 'P'], ['Trichechus manatus', 'P'],
    ['Heloderma horridum', 'A'], ['Totoaba macdonaldi', 'P'], ['Amazona oratrix', 'P'],
    ['Danaus plexippus', 'Pr'],
  ])('%s is %s', (name, category) => {
    const hit = rows.filter((r) => publishedName(r) === name);
    expect(hit.map((r) => r.category)).toEqual([category]);
  });

  it('matches a subspecies listing by its own name only', () => {
    const wolf = rows.find((r) => publishedName(r) === 'Canis lupus subsp. baileyi')!;
    expect(matchNames(wolf)).toContain('Canis lupus subsp. baileyi');
    expect(matchNames(wolf)).not.toContain('Canis lupus');
  });

  it('gives population-limited listings no name to match', () => {
    const pop = rows.filter((r) => /poblaci|pobl\./i.test(publishedName(r)));
    expect(pop.length).toBeGreaterThan(0);
    for (const r of pop) expect(matchNames(r)).toEqual([]);
  });
});

describe('parseCsv', () => {
  it('skips comment lines and reads quoted fields', () => {
    expect(parseCsv('# note\na,b\n"x, ""y""",z\n')).toEqual([{ a: 'x, "y"', b: 'z' }]);
  });
  it('rejects a row with the wrong number of fields', () => {
    expect(() => parseCsv('a,b\n1,2,3\n')).toThrow(/3 fields/);
  });
});

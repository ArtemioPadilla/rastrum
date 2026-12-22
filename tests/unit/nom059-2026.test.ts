import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCsv, publishedName } from '../../scripts/lib/nom059-sql';
import { compare, renderComparison, nameKey, mdCell } from '../../scripts/lib/nom059-compare';

const OLD = readFileSync('docs/specs/infra/reference/nom059-anexo-iii-2019.csv', 'utf8');
const NEW = readFileSync('docs/specs/infra/reference/nom059-2026.csv', 'utf8');
const REVIEW = readFileSync('docs/specs/infra/reference/nom059-2019-to-2026.md', 'utf8');
const rows = parseCsv(NEW);

describe('NOM-059-SEMARNAT-2026 reference list', () => {
  it('keeps its provenance and both dates', () => {
    const header = NEW.split('\n').filter((l) => l.startsWith('#')).join('\n');
    expect(header).toContain('https://dof.gob.mx/nota_detalle.php?codigo=5808289&fecha=21/12/2026');
    expect(header).toMatch(/Source HTML sha256 [0-9a-f]{64}/);
    expect(header).toContain('In force from 2027-06-19');
    expect(header).toContain('2027-06-20'); // the one-day doubt
    expect(header).toContain('Transitorio PRIMERO');
    expect(header).toContain('GBIF Backbone Taxonomy');
  });

  it('has every listing of the published tables', () => {
    expect(rows).toHaveLength(2759);
    const byCat = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.category]: (acc[r.category] ?? 0) + 1 }), {});
    expect(byCat).toEqual({ Pr: 1170, A: 943, P: 599, E: 47 });
    expect(new Set(rows.map((r) => r.group))).toEqual(new Set(
      ['HONGOS', 'PLANTAS', 'INVERTEBRADOS', 'PECES', 'ANFIBIOS', 'REPTILES', 'AVES', 'MAMÍFEROS']));
  });

  // Rows read from the published tables.
  it.each([
    ['Agaricus augustus', 'A'], ['Dermophis mexicanus', 'Pr'], ['Tinamus major', 'A'],
    ['Caluromys derbianus', 'A'], ['Entosphenus tridentatus', 'A'], ['Hydrobates macrodactylus', 'E'],
    ['Actinemys pallida', 'A'], ['Astrophytum caput-medusae', 'P'],
  ])('%s is %s', (name, cat) => {
    expect(rows.find((r) => r.match_name === name)?.category).toBe(cat);
  });

  it('a wrapped table line is joined to its listing, not a listing of its own', () => {
    const t = rows.find((r) => r.match_name === 'Turbinicarpus lophophoroides');
    expect(t?.author).toBe('(Werderm.) Buxb. & Backeb., 1937');
    expect(rows.every((r) => r.genus)).toBe(true);
  });

  it('listings limited to some populations have no match name', () => {
    const pop = rows.filter((r) => !r.match_name).map(publishedName);
    expect(pop.length).toBeGreaterThan(0);
    for (const p of pop) expect(p).toMatch(/pobl|exclusivamente|Halodule/i);
  });
});

describe('the 2019 → 2026 review list', () => {
  const c = compare(OLD, NEW);

  it('is exactly what the generator renders (npx --yes tsx scripts/compare-nom059.ts)', () => {
    expect(REVIEW).toBe(renderComparison(c, '2019', '2026') + '\n');
  });

  it('puts every listing of each list in exactly one group', () => {
    const same = c.unchanged.length + c.movedUp.length + c.movedDown.length;
    expect(same + c.renamed.length + c.removed.length + c.notSureOld.length).toBe(c.oldTotal);
    expect(same + c.renamed.length + c.added.length + c.notSureNew.length).toBe(c.newTotal);
    expect(c.oldTotal).toBe(2675);
    expect(c.newTotal).toBe(2759);
  });
});

describe('compare()', () => {
  const head = 'group,subgroup,family,genus,species,infra_rank,infra_name,author,category,endemic,synonyms,match_name,gbif_key,gbif_accepted_name';
  const row = (g: string, sp: string, cat: string, syn = '', key = '', fam = 'F') =>
    `AVES,,${fam},${g},${sp},,,,${cat},,${syn},${g} ${sp},${key},`;
  const csv = (...r: string[]) => [head, ...r].join('\n') + '\n';

  it('pairs the same name and sorts by category change', () => {
    const c = compare(csv(row('Aa', 'bb', 'Pr', '', '1'), row('Cc', 'dd', 'A', '', '2')),
      csv(row('Aa', 'bb', 'A', '', '1'), row('Cc', 'dd', 'A', '', '2')));
    expect([c.movedUp.length, c.unchanged.length]).toEqual([1, 1]);
  });

  it('confirms a rename through a published synonym or a GBIF key, and says which', () => {
    const c = compare(csv(row('Old', 'one', 'A', '', '10'), row('Gen', 'two', 'P', '', '20')),
      csv(row('New', 'one', 'A', 'Old one', '11'), row('Neu', 'deux', 'P', '', '20')));
    expect(c.renamed.map((p) => p.evidence).sort()).toEqual(['GBIF key', 'published synonym']);
    expect([c.added.length, c.removed.length]).toEqual([0, 0]);
  });

  it('a split or merge is "not sure", never a rename', () => {
    const c = compare(csv(row('Old', 'one', 'A', '', '10')),
      csv(row('New', 'one', 'A', 'Old one', '11'), row('New', 'two', 'A', 'Old one', '12')));
    expect(c.renamed).toHaveLength(0);
    expect(c.notSureNew).toHaveLength(2);
    expect(c.notSureOld).toHaveLength(1);
  });

  it('a real addition has its own GBIF key and nothing tying it to the old list', () => {
    const c = compare(csv(row('Gone', 'away', 'A', '', '30')), csv(row('Brand', 'new', 'P', '', '40', 'G')));
    expect([c.added.length, c.removed.length]).toEqual([1, 1]);
  });

  it('a possible genus transfer (same family, same epithet) is "not sure"', () => {
    const c = compare(csv(row('Oldgen', 'palmatifida', 'A', '', '30')), csv(row('Newgen', 'palmatifidum', 'A', '', '40')));
    expect([c.added.length, c.removed.length, c.notSureNew.length, c.notSureOld.length]).toEqual([0, 0, 1, 1]);
  });

  it('a leftover tied to a listing already paired by name is "not sure" (a merge or split)', () => {
    const c = compare(csv(row('Keep', 'one', 'A', '', '1'), row('Merged', 'away', 'A', '', '2')),
      csv(row('Keep', 'one', 'A', 'Merged away', '1')));
    expect(c.removed).toHaveLength(0);
    expect(c.notSureOld.map((x) => x.why)).toEqual(['tied to Keep one (2026, listed in both): merged into it?']);
  });

  it('a name with no GBIF match is "not sure"', () => {
    const c = compare(csv(), csv(row('Unk', 'nown', 'A')));
    expect(c.notSureNew).toHaveLength(1);
    expect(c.noGbifMatch).toHaveLength(1);
  });

  it('nameKey drops rank words and case', () => {
    expect(nameKey('Canis lupus subsp. baileyi')).toBe('canis lupus baileyi');
  });

  it('mdCell escapes backslashes as well as pipes, so a cell cannot end early', () => {
    expect(mdCell('a|b')).toBe('a\\|b');
    expect(mdCell('a\\|b')).toBe('a\\\\\\|b');
    expect(mdCell('end\\')).toBe('end\\\\');
  });
});

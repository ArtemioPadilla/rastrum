// Renders the NOM-059 reference lists (docs/specs/infra/reference/*.csv)
// into the generated block of supabase-schema.sql, one source per list.
// The CSVs are the committed source; the block is derived from them and
// checked by tests/unit/nom059-sql.test.ts. When each list is in force is
// in public.nom059_sources (supabase-schema.sql), not here.

export const NOM059_SOURCE = 'dof-2019-11-14';
export const NOM059_LISTS = [
  { source: 'dof-2019-11-14', csv: 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv' },
  { source: 'dof-2026-12-21', csv: 'docs/specs/infra/reference/nom059-2026.csv' },
] as const;
export const BLOCK_BEGIN = '-- BEGIN GENERATED: nom059_species';
export const BLOCK_END = '-- END GENERATED: nom059_species';

export type Nom059Row = Record<string, string>;

/** RFC 4180 CSV with '#' comment lines before the header. */
export function parseCsv(text: string): Nom059Row[] {
  const lines = text.split('\n').filter((l) => !l.startsWith('#'));
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  const body = lines.join('\n');
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { record.push(field); field = ''; }
    else if (c === '\n') { record.push(field); records.push(record); record = []; field = ''; }
    else field += c;
  }
  if (field !== '' || record.length) { record.push(field); records.push(record); }
  const [header, ...rest] = records.filter((r) => r.length > 1 || r[0] !== '');
  return rest.map((r) => {
    if (r.length !== header.length) throw new Error(`CSV row has ${r.length} fields, header has ${header.length}: ${r.join(',')}`);
    return Object.fromEntries(header.map((h, i) => [h, r[i]]));
  });
}

export function publishedName(r: Nom059Row): string {
  return [r.genus, r.species, r.infra_rank, r.infra_name].filter(Boolean).join(' ');
}

/**
 * Names a taxon can be matched by: the matching form of the published
 * name, the published synonyms and GBIF's accepted name. A row whose
 * listing is limited to some populations has no match_name and matches
 * no name, because a name alone cannot tell those populations apart.
 */
export function matchNames(r: Nom059Row): string[] {
  if (!r.match_name) return [];
  const names = [r.match_name, ...r.synonyms.split(';').map((s) => s.trim()), r.gbif_accepted_name];
  return [...new Set(names.filter(Boolean))];
}

const sqlText = (s: string) => `'${s.replace(/'/g, "''")}'`;

function renderSource(source: string, csv: string): string {
  const rows = parseCsv(csv);
  const seen = new Set<string>();
  const values = rows.map((r) => {
    const listed = publishedName(r);
    if (seen.has(listed)) throw new Error(`duplicate listing in ${source}: ${listed}`);
    seen.add(listed);
    if (!['E', 'P', 'A', 'Pr'].includes(r.category)) throw new Error(`bad category for ${listed}: ${r.category}`);
    if (r.gbif_key && !/^\d+$/.test(r.gbif_key)) throw new Error(`bad gbif_key for ${listed}`);
    const names = matchNames(r).map(sqlText).join(',');
    return `  (${sqlText(listed)},${sqlText(r.category)},${r.gbif_key || 'NULL'},ARRAY[${names}]::text[])`;
  });
  return [
    `-- ${source}`,
    'WITH v(listed_name, category, gbif_key, names) AS (VALUES',
    values.join(',\n'),
    '), upserted AS (',
    '  INSERT INTO public.nom059_species (source, listed_name, category, gbif_key, names)',
    `  SELECT ${sqlText(source)}, v.listed_name, v.category, v.gbif_key, v.names FROM v`,
    '  ON CONFLICT (source, listed_name) DO UPDATE',
    '     SET category = EXCLUDED.category, gbif_key = EXCLUDED.gbif_key, names = EXCLUDED.names',
    '   WHERE (nom059_species.category, nom059_species.gbif_key, nom059_species.names)',
    '         IS DISTINCT FROM (EXCLUDED.category, EXCLUDED.gbif_key, EXCLUDED.names)',
    '  RETURNING 1',
    ')',
    'DELETE FROM public.nom059_species s',
    ` WHERE s.source = ${sqlText(source)}`,
    '   AND NOT EXISTS (SELECT 1 FROM v WHERE v.listed_name = s.listed_name);',
  ].join('\n');
}

/** The generated block for the given lists, in order. */
export function renderNom059Block(lists: ReadonlyArray<{ source: string; csv: string }>): string {
  return [
    `${BLOCK_BEGIN} (scripts/generate-nom059-sql.ts; do not edit by hand)`,
    ...lists.map((l) => renderSource(l.source, l.csv)),
    BLOCK_END,
  ].join('\n');
}

/** Replaces the generated block in the schema text (which must contain one). */
export function spliceBlock(schema: string, block: string): string {
  const start = schema.indexOf(BLOCK_BEGIN);
  const end = schema.indexOf(BLOCK_END);
  if (start < 0 || end < start) throw new Error('nom059 generated block markers not found in schema');
  return schema.slice(0, start) + block + schema.slice(end + BLOCK_END.length);
}

/** The block as it stands in the schema text. */
export function extractBlock(schema: string): string {
  const start = schema.indexOf(BLOCK_BEGIN);
  const end = schema.indexOf(BLOCK_END);
  if (start < 0 || end < start) throw new Error('nom059 generated block markers not found in schema');
  return schema.slice(start, end + BLOCK_END.length);
}

// Regenerates the nom059_species data block in supabase-schema.sql from
// the reference CSVs listed in NOM059_LISTS (scripts/lib/nom059-sql.ts).
//   npx --yes tsx scripts/generate-nom059-sql.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { NOM059_LISTS, renderNom059Block, spliceBlock } from './lib/nom059-sql';

const SCHEMA = 'docs/specs/infra/supabase-schema.sql';

const block = renderNom059Block(NOM059_LISTS.map((l) => ({ source: l.source, csv: readFileSync(l.csv, 'utf8') })));
writeFileSync(SCHEMA, spliceBlock(readFileSync(SCHEMA, 'utf8'), block));
process.stdout.write(`nom059_species block written to ${SCHEMA}\n`);

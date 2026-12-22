// Regenerates the nom059_species data block in supabase-schema.sql from
// docs/specs/infra/reference/nom059-anexo-iii-2019.csv.
//   npx --yes tsx scripts/generate-nom059-sql.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { renderNom059Block, spliceBlock } from './lib/nom059-sql';

const CSV = 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv';
const SCHEMA = 'docs/specs/infra/supabase-schema.sql';

const block = renderNom059Block(readFileSync(CSV, 'utf8'));
writeFileSync(SCHEMA, spliceBlock(readFileSync(SCHEMA, 'utf8'), block));
process.stdout.write(`nom059_species block written to ${SCHEMA}\n`);

// Writes docs/specs/infra/reference/nom059-2019-to-2026.md from the two
// reference CSVs (scripts/lib/nom059-compare.ts). No network.
//   npx --yes tsx scripts/compare-nom059.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { compare, renderComparison } from './lib/nom059-compare';

export const OLD_CSV = 'docs/specs/infra/reference/nom059-anexo-iii-2019.csv';
export const NEW_CSV = 'docs/specs/infra/reference/nom059-2026.csv';
export const OUT = 'docs/specs/infra/reference/nom059-2019-to-2026.md';

const c = compare(readFileSync(OLD_CSV, 'utf8'), readFileSync(NEW_CSV, 'utf8'));
writeFileSync(OUT, renderComparison(c, '2019', '2026') + '\n');
process.stdout.write(`${OUT}: renamed ${c.renamed.length}, added ${c.added.length}, removed ${c.removed.length}, not sure ${c.notSureNew.length}/${c.notSureOld.length}\n`);

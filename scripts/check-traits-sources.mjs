#!/usr/bin/env node
// Checks that every source link in docs/specs/infra/taxon-traits-seed.sql
// names the species of its row: each https://www.naturalista.mx/taxa/<id>
// is looked up on the iNaturalist API (Naturalista shares its taxon ids)
// and its name must equal the row's scientific_name. Any other link is
// reported for a manual check.
//
// Needs the network, so it is not part of CI: run it whenever the seed's
// rows or links change (docs/runbooks/seeds.md).
//
// usage: node scripts/check-traits-sources.mjs [seed-file]
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'docs/specs/infra/taxon-traits-seed.sql';
const sql = readFileSync(file, 'utf8');
const rows = [...sql.matchAll(/\('([^']+)', '(en|es)', ARRAY\[[\s\S]*?\], '([^']*)'\)/g)]
  .map(([, name, lang, url]) => ({ name, lang, url }));
if (rows.length === 0) {
  console.error(`no rows found in ${file}`);
  process.exit(2);
}

const ID = /^https:\/\/www\.naturalista\.mx\/taxa\/(\d+)$/;
const other = rows.filter((r) => !ID.test(r.url));
const ids = [...new Set(rows.map((r) => r.url.match(ID)?.[1]).filter(Boolean))];

const names = new Map();
for (let i = 0; i < ids.length; i += 30) {
  const chunk = ids.slice(i, i + 30);
  const res = await fetch(`https://api.inaturalist.org/v1/taxa/${chunk.join(',')}?per_page=30`, {
    headers: { 'user-agent': 'rastrum-seed-check' },
  });
  if (!res.ok) {
    console.error(`api.inaturalist.org answered ${res.status}`);
    process.exit(2);
  }
  for (const t of (await res.json()).results) names.set(String(t.id), t.name);
}

let bad = 0;
for (const r of rows) {
  const id = r.url.match(ID)?.[1];
  if (!id) continue;
  const found = names.get(id);
  if (found !== r.name) {
    bad++;
    console.log(`MISMATCH ${r.name} [${r.lang}]: taxa/${id} is ${found ?? 'not found'}`);
  }
}
for (const r of other) console.log(`CHECK BY HAND ${r.name} [${r.lang}]: ${r.url || '(no link)'}`);
console.log(`${rows.length} rows, ${ids.length} ids checked, ${bad} mismatched, ${other.length} other links`);
process.exit(bad > 0 ? 1 : 0);

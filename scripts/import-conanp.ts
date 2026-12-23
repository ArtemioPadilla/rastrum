#!/usr/bin/env tsx
/**
 * Loads Mexico's federal protected areas (data/conanp/, from CONANP's open
 * data) into public.places.
 *
 *   npx tsx scripts/import-conanp.ts [--dry-run]
 *
 * --dry-run does everything against the database, prints the counts and
 * rolls back. Env: SUPABASE_DB_URL. System: psql. The rules live in
 * scripts/sql/import-conanp.sql, which has its own tests.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { AREAS_FILE, editionProblem, readEdition } from './lib/conanp';

const dryRun = process.argv.includes('--dry-run');
const dbUrl = process.env.SUPABASE_DB_URL;

function main() {
  if (!dbUrl) throw new Error('SUPABASE_DB_URL is not set');
  const edition = readEdition();
  console.log(`[conanp] edition: ${edition.label}, brought on ${edition.fetched}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conanp-'));
  try {
    const csv = path.join(dir, 'areas.csv');
    fs.writeFileSync(csv, gunzipSync(fs.readFileSync(AREAS_FILE)));
    const load = path.join(dir, 'load.sql');
    fs.writeFileSync(load, [
      'BEGIN;',
      'CREATE TEMP TABLE conanp_in (wkt text, id_anp text, nombre text, cat_manejo text, estados text) ON COMMIT DROP;',
      `\\copy conanp_in FROM '${csv}' WITH (FORMAT csv, HEADER true)`,
      `\\i ${path.resolve('scripts/sql/import-conanp.sql')}`,
      dryRun ? 'ROLLBACK;' : 'COMMIT;',
    ].join('\n'));
    // psql's own error lines carry no connection string; geometry is never echoed.
    const res = spawnSync('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse', '-f', load], { encoding: 'utf-8' });
    for (const line of (res.stderr ?? '').split('\n').filter((l) => /NOTICE|ERROR|FATAL/.test(l))) {
      console.log(line.slice(0, 300).replace(/^.*?(NOTICE|ERROR|FATAL): */, '[conanp] '));
    }
    if (res.status !== 0) throw new Error('nothing was loaded');
    console.log(`[conanp] ${dryRun ? 'dry run: rolled back' : 'done'}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // After the load: an old edition is still the best there is.
  const problem = editionProblem(edition, new Date());
  if (problem) throw new Error(problem);
}

try {
  main();
} catch (err) {
  console.error(`[conanp] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

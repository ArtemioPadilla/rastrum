#!/usr/bin/env tsx
/**
 * Loads Mexico's federal protected areas (CONANP) into public.places.
 *
 *   npx tsx scripts/import-conanp.ts [--dry-run] [--archive <file.zip>]
 *
 * --dry-run does everything against the database, prints the counts and
 * rolls back. --archive uses a local file instead of downloading.
 *
 * Env: SUPABASE_DB_URL. System: ogr2ogr (gdal-bin), unzip, psql.
 * The rules live in scripts/sql/import-conanp.sql, which has its own tests.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONANP_PAGE, findShapefile, shapefileMember } from './lib/conanp';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const archiveAt = args.indexOf('--archive');
const local = archiveAt === -1 ? undefined : args[archiveAt + 1];
const dbUrl = process.env.SUPABASE_DB_URL;

async function get(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, attempt * 5_000));
    }
  }
}

function run(cmd: string, argv: string[]): string {
  const res = spawnSync(cmd, argv, { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`${cmd} failed: ${(res.stderr || res.error?.message || '').split('\n')[0]}`);
  return res.stdout;
}

async function main() {
  if (!dbUrl) throw new Error('SUPABASE_DB_URL is not set');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conanp-'));
  try {
    let zip = local;
    if (!zip) {
      const edition = findShapefile((await get(CONANP_PAGE)).toString('utf-8'));
      console.log(`[conanp] edition: ${edition.label || '?'} ${path.basename(edition.url)}`);
      zip = path.join(dir, 'areas.zip');
      fs.writeFileSync(zip, await get(edition.url));
    }
    const shp = shapefileMember(run('unzip', ['-Z1', zip]).split('\n').filter(Boolean));
    run('unzip', ['-q', '-o', zip, '-d', path.join(dir, 'shp')]);

    const csv = path.join(dir, 'areas.csv');
    run('ogr2ogr', [
      '-f', 'CSV', csv, path.join(dir, 'shp', shp),
      '-t_srs', 'EPSG:4326',
      '-select', 'ID_ANP,NOMBRE,CAT_MANEJO,ESTADOS',
      '-lco', 'GEOMETRY=AS_WKT',
    ]);

    const load = path.join(dir, 'load.sql');
    fs.writeFileSync(load, [
      'BEGIN;',
      'CREATE TEMP TABLE conanp_in (wkt text, id_anp text, nombre text, cat_manejo text, estados text) ON COMMIT DROP;',
      `\\copy conanp_in FROM '${csv}' WITH (FORMAT csv, HEADER true)`,
      `\\i ${path.resolve('scripts/sql/import-conanp.sql')}`,
      dryRun ? 'ROLLBACK;' : 'COMMIT;',
    ].join('\n'));
    // psql's own error lines carry no connection string; geometry is never echoed.
    const res = spawnSync('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-f', load], { encoding: 'utf-8' });
    const notices = (res.stderr ?? '').split('\n').filter((l) => /NOTICE|ERROR/.test(l)).map((l) => l.slice(0, 300));
    for (const line of notices) console.log(line.replace(/^.*?(NOTICE|ERROR): */, '[conanp] '));
    if (res.status !== 0) throw new Error('the load was rolled back');
    console.log(`[conanp] ${dryRun ? 'dry run: rolled back' : 'done'}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(`[conanp] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

#!/usr/bin/env tsx
/**
 * Brings CONANP's current protected-areas file into data/conanp/, which
 * scripts/import-conanp.ts loads. Run it where sig.conanp.gob.mx answers:
 * it does not answer GitHub's runners. docs/runbooks/protected-areas.md.
 *
 *   npx tsx scripts/fetch-conanp.ts
 *
 * System: ogr2ogr (gdal-bin), unzip. Outlines are kept to 1 m, far finer
 * than a phone's position, so the file stays small enough for the repo.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { AREAS_FILE, CONANP_PAGE, EDITION_FILE, findShapefile, roundCoordinates, shapefileMember, type StoredEdition } from './lib/conanp';

function run(cmd: string, argv: string[]): string {
  const res = spawnSync(cmd, argv, { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`${cmd} failed: ${res.stderr || res.error?.message}`);
  return res.stdout;
}

async function get(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conanp-'));
  try {
    const current = findShapefile((await get(CONANP_PAGE)).toString('utf-8'));
    const zip = path.join(dir, 'areas.zip');
    const bytes = await get(current.url);
    fs.writeFileSync(zip, bytes);
    const shp = shapefileMember(run('unzip', ['-Z1', zip]).split('\n').filter(Boolean));
    run('unzip', ['-q', '-o', zip, '-d', path.join(dir, 'shp')]);

    const csv = path.join(dir, 'areas.csv');
    run('ogr2ogr', [
      '-f', 'CSV', csv, path.join(dir, 'shp', shp),
      '-t_srs', 'EPSG:4326',
      '-simplify', '0.00001',
      '-select', 'ID_ANP,NOMBRE,CAT_MANEJO,ESTADOS',
      '-lco', 'GEOMETRY=AS_WKT',
    ]);
    const areas = roundCoordinates(fs.readFileSync(csv, 'utf-8'));
    const edition: StoredEdition = {
      source: 'Comisión Nacional de Áreas Naturales Protegidas (CONANP)',
      url: current.url,
      label: current.label,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      fetched: new Date().toISOString().slice(0, 10),
      areas: areas.trimEnd().split('\n').length - 1,
    };
    fs.mkdirSync(path.dirname(AREAS_FILE), { recursive: true });
    fs.writeFileSync(AREAS_FILE, gzipSync(areas, { level: 9 }));
    fs.writeFileSync(EDITION_FILE, `${JSON.stringify(edition, null, 2)}\n`);
    console.log(`[conanp] ${edition.label}: ${edition.areas} areas in ${AREAS_FILE}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error('[conanp]', err);
  process.exit(1);
});

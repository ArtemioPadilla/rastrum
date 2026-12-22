#!/usr/bin/env tsx
/**
 * scripts/import-wdpa.ts
 * ──────────────────────
 * M-Loc-1: Download WDPA GeoPackage for Mexico (and optionally LATAM), parse
 * features with ogr2ogr, and upsert into public.places as place_type='protected_area'.
 *
 * Usage:
 *   npx tsx scripts/import-wdpa.ts [--dry-run | --sample] [--country MEX] [--archive <release.zip>]
 *
 * Env:
 *   SUPABASE_DB  — postgres:// connection string (required unless --dry-run)
 *
 * Dependencies (Node):
 *   - node-fetch (or native fetch in Node 18+)
 *   - child_process (stdlib)
 *   - fs/path/os (stdlib)
 *
 * System deps:
 *   - gdal-bin (ogr2ogr) — installed in CI via apt-get
 *
 * Output:
 *   Inserted: N  Updated: M  Skipped: K
 *
 * Notes:
 *   - WDPA data is CC BY 4.0 (protectedplanet.net).
 *   - Upsert key: source_id (WDPA_PID). ON CONFLICT updates geometry + name.
 *   - v1: MEX only. v2: extend COUNTRY_CODES list for LATAM.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import * as https from "node:https";
import * as http from "node:http";
import { headStatusProbe, resolveWdpaUrl } from "./lib/wdpa-release";
import { classifySite, countryWhere, partArchives, polygonMembers, type SkipReason } from "./lib/wdpa-archive";

// ─── Config ───────────────────────────────────────────────────────────────────

// WDPA bulk download — free shapefile, no API key required (CC BY 4.0).
// The release name changes monthly; resolveWdpaUrl() finds the current one.
// Override with WDPA_RELEASE=WDPA_<Mon><YYYY>_Public_shp.zip if needed.

// ISO3 codes to import (v1: Mexico only; expand for LATAM in v2)
const DEFAULT_COUNTRIES = ["MEX"];

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
// --dry-run: everything (download, extract, filter) except the DB writes.
// --sample: skip the download and use one built-in feature (implies --dry-run).
const SAMPLE = args.includes("--sample");
const DRY_RUN = SAMPLE || args.includes("--dry-run");
const countryIdx = args.indexOf("--country");
const COUNTRIES: string[] =
  countryIdx !== -1 && args[countryIdx + 1]
    ? [args[countryIdx + 1].toUpperCase()]
    : DEFAULT_COUNTRIES;
// --archive <file>: use a local release zip instead of downloading (tests,
// dry runs over real data). With --dry-run it is read but nothing is written.
const archiveIdx = args.indexOf("--archive");
const ARCHIVE: string | undefined =
  archiveIdx !== -1 && args[archiveIdx + 1] ? path.resolve(args[archiveIdx + 1]) : undefined;

console.log(
  `[wdpa-import] countries=${COUNTRIES.join(",")} dry_run=${DRY_RUN} sample=${SAMPLE}`
);

// ─── DB connection ────────────────────────────────────────────────────────────

const DB_URL = process.env.SUPABASE_DB || process.env.SUPABASE_DB_URL;
if (!DRY_RUN && !DB_URL) {
  console.error(
    "[wdpa-import] ERROR: SUPABASE_DB or SUPABASE_DB_URL env var required (or use --dry-run)"
  );
  process.exit(1);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function slugify(name: string, dedup: string = ""): string {
  return (
    name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "") // strip diacritics
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) + dedup
  );
}

function downloadFile(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const protocol = url.startsWith("https") ? https : http;
    protocol
      .get(url, (res) => {
        if (
          res.statusCode === 301 ||
          res.statusCode === 302 ||
          res.statusCode === 307
        ) {
          // Follow redirect
          downloadFile(res.headers.location!, dest).then(resolve).catch(reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} from ${url}`));
          return;
        }
        res.pipe(file);
        file.on("finish", () => file.close(() => resolve()));
        file.on("error", reject);
      })
      .on("error", reject);
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

type Feature = { type: string; properties: Record<string, unknown>; geometry: object };

function zipEntries(zipPath: string): string[] {
  const res = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`unzip -Z1 ${zipPath} failed: ${res.stderr}`);
  return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

function unzipMembers(zipPath: string, members: string[], destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const res = spawnSync("unzip", ["-q", "-o", zipPath, ...members, "-d", destDir], { stdio: "inherit" });
  if (res.status !== 0) throw new Error(`unzip ${zipPath} (${members.join(", ")}) failed with exit code ${res.status}`);
}

function freeGb(dir: string): string {
  try {
    const s = fs.statfsSync(dir);
    return ((s.bavail * s.bsize) / 1e9).toFixed(1);
  } catch {
    return "?";
  }
}

function countLines(file: string): number {
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  let n = 0;
  try {
    for (let read; (read = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) {
      for (let i = 0; i < read; i++) if (buf[i] === 10) n++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return n;
}

/**
 * Extracts one part at a time (and only its polygon layer), filters it to
 * the requested countries with ogr2ogr into line-delimited GeoJSON, then
 * deletes the extracted files before the next part, so peak disk is the
 * archive + one part + one layer. Returns the per-part GeoJSONSeq files:
 * one feature per line, streamed later, because a single GeoJSON document
 * for a country with many sites can exceed Node's 512 MB string limit.
 */
function extractParts(archive: string, workDir: string, where: string): string[] {
  const parts = partArchives(zipEntries(archive));
  console.log(`[wdpa-import] ${parts.length} parts: ${parts.join(", ")}`);
  return parts.map((part, i) => {
    const t0 = Date.now();
    const partDir = path.join(workDir, `part-${i}`);
    unzipMembers(archive, [part], partDir);
    const partZip = path.join(partDir, part);
    const members = polygonMembers(zipEntries(partZip));
    const layerDir = path.join(partDir, "layer");
    unzipMembers(partZip, members, layerDir);
    fs.rmSync(partZip);

    const out = path.join(workDir, `part-${i}.geojsonl`);
    const res = spawnSync(
      "ogr2ogr",
      ["-f", "GeoJSONSeq", out, path.join(layerDir, members[0]), "-where", where, "-t_srs", "EPSG:4326"],
      { stdio: "inherit" }
    );
    const free = freeGb(workDir);
    fs.rmSync(partDir, { recursive: true, force: true });
    if (res.status !== 0) throw new Error(`ogr2ogr failed on ${part} with exit code ${res.status}`);
    console.log(
      `[wdpa-import] ${part}: ${countLines(out)} features in ${((Date.now() - t0) / 1000).toFixed(0)} s (free disk before cleanup: ${free} GB)`
    );
    return out;
  });
}

async function* readFeatures(files: string[]): AsyncGenerator<Feature> {
  for (const file of files) {
    const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const raw of lines) {
      const line = raw.replace(/^\x1e/, "").trim();
      if (line) yield JSON.parse(line) as Feature;
    }
  }
}

const SAMPLE_FEATURE: Feature = {
  type: "Feature",
  properties: {
    SITE_ID: 555705445,
    SITE_TYPE: "PA",
    NAME: "Reserva de la Biosfera Tehuacán-Cuicatlán",
    ISO3: "MEX",
  },
  geometry: {
    type: "Polygon",
    coordinates: [[[-97.7, 18.1], [-97.0, 18.1], [-97.0, 18.8], [-97.7, 18.8], [-97.7, 18.1]]],
  },
};

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wdpa-"));
  console.log(`[wdpa-import] workdir: ${tmpDir} (free: ${freeGb(tmpDir)} GB)`);
  const where = countryWhere(COUNTRIES);

  try {
    // 1. Get the archive: --archive <file>, else download the current release.
    let archive = ARCHIVE;
    if (!archive) {
      const wdpaUrl = await resolveWdpaUrl({
        now: new Date(),
        probe: headStatusProbe,
        override: process.env.WDPA_RELEASE,
      });
      console.log(`[wdpa-import] Release: ${wdpaUrl}`);
      if (SAMPLE) {
        console.log(`[wdpa-import] SAMPLE: not downloading ${wdpaUrl}; using one built-in feature`);
      } else {
        archive = path.join(tmpDir, "wdpa.zip");
        const t0 = Date.now();
        await downloadFile(wdpaUrl, archive);
        const gb = (fs.statSync(archive).size / 1e9).toFixed(2);
        console.log(`[wdpa-import] Downloaded ${gb} GB in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      }
    }

    // 2. Every part's polygon layer, filtered by country.
    const seqFiles = archive ? extractParts(archive, tmpDir, where) : [];
    if (archive && archive !== ARCHIVE) fs.rmSync(archive);
    const features: AsyncIterable<Feature> = archive
      ? readFeatures(seqFiles)
      : (async function* () {
          yield SAMPLE_FEATURE;
        })();

    // 3. Keep protected areas (not OECMs) with an id and a name; upsert each.
    const seenSlugs = new Set<string>();
    let total = 0,
      importable = 0,
      transboundary = 0,
      inserted = 0,
      updated = 0,
      failed = 0;
    const skipped: Record<SkipReason | "no_geometry", number> = {
      oecm: 0,
      other_country: 0,
      missing_fields: 0,
      no_geometry: 0,
    };

    for await (const feature of features) {
      total++;
      const verdict = classifySite(feature.properties ?? {}, COUNTRIES);
      if ("skip" in verdict) {
        skipped[verdict.skip]++;
        continue;
      }
      if (!feature.geometry) {
        skipped.no_geometry++;
        continue;
      }
      importable++;
      if (verdict.site.transboundary) transboundary++;
      const { id: wdpaId, name, iso3 } = verdict.site;
      const geometry = feature.geometry;

      // Build slug (dedup with numeric suffix)
      const baseSlug = slugify(name);
      let slug = baseSlug;
      let dedup = 2;
      while (seenSlugs.has(slug)) {
        slug = `${baseSlug}_${dedup++}`;
      }
      seenSlugs.add(slug);

      const geometryWkt = JSON.stringify(geometry);

      if (DRY_RUN) {
        if (inserted < 5) {
          console.log(`  [dry-run] Would upsert: slug=${slug} source_id=${wdpaId} iso3=${iso3}`);
        }
        inserted++;
        continue;
      }

      // Upsert via psql
      const sql = `
        INSERT INTO public.places (
          slug, name, place_type, geometry, source, source_id, country_code, updated_at
        )
        VALUES (
          ${quoteSQL(slug)},
          ${quoteSQL(name)},
          'protected_area',
          ST_GeomFromGeoJSON(${quoteSQL(geometryWkt)})::geography,
          'wdpa',
          ${quoteSQL(wdpaId)},
          ${quoteSQL(iso3ToAlpha2(iso3) ?? iso3)},
          now()
        )
        ON CONFLICT (slug) DO UPDATE
          SET geometry   = EXCLUDED.geometry,
              name       = EXCLUDED.name,
              source_id  = EXCLUDED.source_id,
              updated_at = now()
        RETURNING (xmax = 0) AS was_inserted;
      `;

      // SQL goes on stdin: one argv string is capped at 128 KB on Linux, and
      // large polygons exceed it. Errors log the id and psql's first line
      // only, never the command (connection string) or the geometry.
      const res = spawnSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], {
        input: sql,
        encoding: "utf-8",
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
      if (res.status === 0) {
        if (res.stdout.trim() === "t") inserted++;
        else updated++;
      } else {
        failed++;
        const reason = (res.stderr || res.error?.message || `exit ${res.status}`).split("\n")[0];
        console.error(`[wdpa-import] Upsert failed for site ${wdpaId}: ${reason}`);
      }
    }

    console.log(
      `[wdpa-import] ${total} features matched the ${COUNTRIES.join(",")} prefilter: ${importable} protected areas to import (${transboundary} transboundary); skipped ${total - importable}: ` +
        Object.entries(skipped).map(([k, v]) => `${k}=${v}`).join(" ")
    );
    console.log(
      `\n[wdpa-import] Done. Inserted: ${inserted}  Updated: ${updated}  Failed: ${failed}`
    );
    if (importable === 0) {
      throw new Error(
        `No importable protected areas for ${COUNTRIES.join(",")} (${total} features). ` +
          `The archive layout or attribute names may have changed.`
      );
    }
    if (failed > 0) {
      throw new Error(`${failed} of ${importable} upserts failed`);
    }
  } finally {
    // Cleanup temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ─── SQL/shell quoting helpers ────────────────────────────────────────────────

function quoteSQL(s: string): string {
  return "'" + s.replace(/'/g, "''") + "'";
}


// Basic ISO3 → ISO2 mapping for common LATAM/MX countries (v1: MEX only needed)
const ISO3_TO_ISO2: Record<string, string> = {
  MEX: "MX",
  GTM: "GT",
  BLZ: "BZ",
  HND: "HN",
  SLV: "SV",
  NIC: "NI",
  CRI: "CR",
  PAN: "PA",
  COL: "CO",
  VEN: "VE",
  ECU: "EC",
  PER: "PE",
  BOL: "BO",
  BRA: "BR",
  PRY: "PY",
  URY: "UY",
  ARG: "AR",
  CHL: "CL",
  CUB: "CU",
  DOM: "DO",
};

function iso3ToAlpha2(iso3: string): string | null {
  return ISO3_TO_ISO2[iso3.toUpperCase()] ?? null;
}

// ─── Run ──────────────────────────────────────────────────────────────────────

main().catch((err) => {
  console.error("[wdpa-import] Fatal:", err);
  process.exit(1);
});

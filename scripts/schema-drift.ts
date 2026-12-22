#!/usr/bin/env tsx
/**
 * Schema drift report (run by .github/workflows/schema-drift-report.yml).
 *
 *   tsx scripts/schema-drift.ts --prod <fingerprints> --file <fingerprints> \
 *     [--allowlist infra/schema-drift-allowlist.txt] \
 *     [--targets-out <json>] [--explain <facts>]
 *
 * --targets-out writes the production-only objects the explain query
 * (scripts/sql/schema-drift-explain.sql) should describe, and exits 0
 * without a report. --explain adds those facts (names, booleans, counts)
 * to the report.
 *
 * Inputs are the outputs of scripts/sql/schema-fingerprint.sql against
 * production and against a fresh apply of the schema file. Prints kinds and
 * names only (never a definition: Actions logs are public), also to
 * $GITHUB_STEP_SUMMARY.
 *
 * Exit 0: no unexplained drift. 1: unexplained drift. 2: an input could
 * not be read or parsed (never reported as "no drift").
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  applyAllowlist,
  diffFingerprints,
  driftCount,
  explainTargets,
  parseAllowlist,
  parseExplain,
  parseFingerprints,
  renderExplain,
  renderReport,
  type ExplainFacts,
} from './lib/schema-drift';

function opt(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(name);
  const v = i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

function main(): number {
  let report;
  let counts;
  try {
    const prod = parseFingerprints(readFileSync(arg('--prod'), 'utf8'));
    const file = parseFingerprints(readFileSync(arg('--file'), 'utf8'));
    // An empty side means a query that returned nothing, not a database
    // with no objects: refuse rather than report everything as drift.
    if (prod.size === 0 || file.size === 0) throw new Error('a fingerprint set is empty');
    const allow = parseAllowlist(readFileSync(arg('--allowlist', 'infra/schema-drift-allowlist.txt'), 'utf8'));
    report = applyAllowlist(diffFingerprints(prod, file), allow);
    counts = { prod: prod.size, file: file.size };
  } catch (e) {
    console.error(`::error::schema drift report could not run: ${e instanceof Error ? e.message : 'error'}`);
    return 2;
  }
  const targets = explainTargets(report);
  const targetsOut = opt('--targets-out');
  if (targetsOut) {
    writeFileSync(targetsOut, JSON.stringify(targets));
    console.warn(`explain targets: ${targets.length}`);
    return 0;
  }
  let facts: ExplainFacts | null = null;
  const explainFile = opt('--explain');
  if (explainFile && existsSync(explainFile)) {
    try {
      facts = parseExplain(readFileSync(explainFile, 'utf8'));
    } catch (e) {
      console.error(`::warning::explain facts not shown: ${e instanceof Error ? e.message : 'error'}`);
    }
  }
  const md = `${renderReport(report, counts)}\n${renderExplain(targets, facts)}`;
  process.stdout.write(`${md}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  const n = driftCount(report.unexplained);
  if (n > 0) {
    console.error(`::error::${n} unexplained schema drift item(s); see the job summary and docs/runbooks/schema-drift.md`);
    return 1;
  }
  return 0;
}

process.exit(main());

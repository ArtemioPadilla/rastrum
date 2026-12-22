#!/usr/bin/env node
// Thresholds that only move one way: tests/ratchets.json holds a recorded
// value per measured number (coverage, bundle sizes, Lighthouse
// accessibility). CI measures, then calls this script:
//
//   node scripts/ratchet.mjs value <name> <measured>
//   node scripts/ratchet.mjs size-limit <size-limit.json>
//   node scripts/ratchet.mjs lighthouse <dir with lhr-*.json>
//
// It fails when a number is worse than recorded, and also when it is better
// than recorded by more than the entry's margin: then the message gives the
// one-line edit that keeps the gain. Several PRs land in parallel, so the
// margin is wide enough that a PR is not asked to record a gain it did not
// make. Results go to $GITHUB_STEP_SUMMARY when it is set.
import { readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATCHETS_FILE = 'tests/ratchets.json';

// The epsilon keeps 54.0 / 1 from becoming 53 or 54.0000001 from 55.
const round = (v, step, dir) =>
  Number(((dir === 'up' ? Math.ceil(v / step - 1e-9) : Math.floor(v / step + 1e-9)) * step).toFixed(6));

/** The value to record for a measurement: what tests/ratchets.json would hold if set today. */
export function suggest(entry, measured) {
  const step = entry.step ?? 1;
  if (entry.better === 'higher') return round(measured - (entry.slack ?? 0), step, 'down');
  return round(measured * (1 + (entry.slack_pct ?? 0) / 100), step, 'up');
}

/** 'worse' | 'better' (past the margin) | 'ok'. */
export function judge(entry, measured) {
  if (entry.better === 'higher') {
    if (measured < entry.value) return 'worse';
    if (measured > entry.value + (entry.margin ?? 0)) return 'better';
    return 'ok';
  }
  // `noise`: bytes that move with chunk hashes, not with code (.size-limit.cjs).
  if (measured > entry.value + (entry.noise ?? 0) + 1e-9) return 'worse';
  const floor = entry.value * (1 - (entry.margin_pct ?? 0) / 100);
  if (measured < floor) return 'better';
  return 'ok';
}

export function message(name, entry, measured) {
  const unit = entry.unit ? ` ${entry.unit}` : '';
  const verdict = judge(entry, measured);
  if (verdict === 'worse') {
    return `FAIL ${name}: ${measured}${unit} is worse than the recorded ${entry.value}${unit}.`;
  }
  if (verdict === 'better') {
    return (
      `Good news, not a regression: ${name} improved to ${measured}${unit} ` +
      `(recorded ${entry.value}${unit}). Keep the gain with this one-line edit in ${RATCHETS_FILE}: ` +
      `"${name}" → "value": ${suggest(entry, measured)}`
    );
  }
  return `ok ${name}: ${measured}${unit} (recorded ${entry.value}${unit})`;
}

export function loadRatchets(root = process.cwd()) {
  return JSON.parse(readFileSync(join(root, RATCHETS_FILE), 'utf8')).ratchets;
}

/** [name, measured] pairs from `size-limit --json` output (bytes → kB). */
export function fromSizeLimit(rows, ratchets) {
  return rows.map((r) => {
    const name = Object.keys(ratchets).find((k) => ratchets[k].size_limit_name === r.name);
    if (!name) throw new Error(`no ratchet for size-limit entry "${r.name}"`);
    return [name, Number((r.size / 1000).toFixed(2))];
  });
}

/**
 * The accessibility score lhci asserts on: the best run of each URL (its
 * default 'optimistic' aggregation), then the lowest of those over URLs.
 */
export function minAccessibility(reports) {
  const best = new Map();
  for (const r of reports) {
    const url = r.requestedUrl ?? r.finalUrl ?? '';
    const score = r.categories.accessibility.score;
    best.set(url, Math.max(best.get(url) ?? -Infinity, score));
  }
  return Math.min(...best.values());
}

/**
 * A gain can only be recorded in a pull request. On a push or a scheduled
 * run it is reported, and the job passes.
 */
export function failsOn(verdict, eventName) {
  if (verdict === 'worse') return true;
  if (verdict === 'better') return !eventName || eventName === 'pull_request';
  return false;
}

function run(argv) {
  const ratchets = loadRatchets();
  const [mode, a, b] = argv;
  let pairs;
  if (mode === 'value') {
    pairs = [[a, Number(b)]];
  } else if (mode === 'size-limit') {
    pairs = fromSizeLimit(JSON.parse(readFileSync(a, 'utf8')), ratchets);
  } else if (mode === 'lighthouse') {
    const reports = readdirSync(a)
      .filter((f) => /^lhr-.*\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(join(a, f), 'utf8')));
    if (reports.length === 0) throw new Error(`no lhr-*.json in ${a}`);
    pairs = [['lighthouse-accessibility', minAccessibility(reports)]];
  } else {
    throw new Error('usage: ratchet.mjs value <name> <measured> | size-limit <json> | lighthouse <dir>');
  }
  let failed = false;
  const lines = [];
  for (const [name, measured] of pairs) {
    const entry = ratchets[name];
    if (!entry) throw new Error(`no ratchet named "${name}" in ${RATCHETS_FILE}`);
    if (!Number.isFinite(measured)) throw new Error(`no measurement for ${name}`);
    const text = message(name, entry, measured);
    if (failsOn(judge(entry, measured), process.env.GITHUB_EVENT_NAME)) failed = true;
    console.log(text);
    lines.push(`- ${text}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Ratchets\n\n${lines.join('\n')}\n`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(run(process.argv.slice(2)));
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(2);
  }
}

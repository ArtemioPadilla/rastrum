#!/usr/bin/env node
// Scores and assertion results only, from a Lighthouse CI run.
//
//   node scripts/lhci-scores.mjs <.lighthouseci dir> <out dir>
//
// The full reports stay on the runner: they hold every network request the
// audited pages made and screenshots of them, and Actions artifacts of this
// repository are public. The out dir gets scores.json (page path and the four
// category scores per run) and assertions.json (the assertion verdicts with
// numbers only); the job summary gets the same table.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'];
const ASSERTION_TYPES = new Set(['minScore', 'maxNumericValue', 'maxLength', 'auditRan']);
const LEVELS = new Set(['error', 'warn', 'off']);
const AUDIT_ID = /^[a-z][a-z0-9-]{0,80}$/;

/** The page path of a URL, nothing else: no host, query or fragment. */
export function pagePath(url) {
  try {
    const p = new URL(String(url)).pathname;
    return /^\/[A-Za-z0-9/_.-]{0,200}$/.test(p) ? p : '(unreadable)';
  } catch {
    return '(unreadable)';
  }
}

/** `categories:performance` or an audit id; anything else is '(other)'. */
function auditName(id, property) {
  if (typeof id !== 'string' || !AUDIT_ID.test(id)) return '(other)';
  if (property === undefined || property === null) return id;
  return typeof property === 'string' && /^[a-z][a-z0-9.-]{0,80}$/.test(property) ? `${id}:${property}` : `${id}:(other)`;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** One row per report: page path and the category scores (0-100). */
export function scoreRows(reports) {
  return reports
    .map((r) => {
      const row = { path: pagePath(r?.finalDisplayedUrl ?? r?.finalUrl ?? r?.requestedUrl) };
      for (const c of CATEGORIES) {
        const s = num(r?.categories?.[c]?.score);
        row[c] = s === null ? null : Math.round(s * 100);
      }
      return row;
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Assertion verdicts with only fixed words and numbers kept. */
export function assertionRows(results) {
  if (!Array.isArray(results)) return [];
  return results
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      path: pagePath(a.url),
      audit: auditName(a.auditId, a.auditProperty),
      type: ASSERTION_TYPES.has(a.name) ? a.name : '(other)',
      level: LEVELS.has(a.level) ? a.level : '(other)',
      passed: a.passed === true,
      expected: num(a.expected),
      actual: num(a.actual),
    }));
}

export function summaryMarkdown(rows, asserts) {
  const fmt = (v) => (v === null ? '–' : String(Math.round(v * 100) / 100));
  const lines = [
    '### Lighthouse scores',
    '',
    '| Page | Performance | Accessibility | Best practices | SEO |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.path} | ${CATEGORIES.map((c) => fmt(r[c])).join(' | ')} |`),
  ];
  const failed = asserts.filter((a) => !a.passed);
  lines.push('', failed.length ? `${failed.length} assertion(s) not met:` : 'All assertions met.');
  for (const a of failed) lines.push(`- ${a.level} ${a.path} ${a.audit} ${a.type}: ${fmt(a.actual)} (limit ${fmt(a.expected)})`);
  return lines.join('\n') + '\n';
}

function main([dir, out]) {
  if (!dir || !out) {
    console.error('usage: lhci-scores.mjs <.lighthouseci dir> <out dir>');
    return 2;
  }
  const reports = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^lhr-.*\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    : [];
  const resultsFile = join(dir, 'assertion-results.json');
  const asserts = assertionRows(existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : []);
  const rows = scoreRows(reports);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'scores.json'), JSON.stringify(rows, null, 2) + '\n');
  writeFileSync(join(out, 'assertions.json'), JSON.stringify(asserts, null, 2) + '\n');
  const md = summaryMarkdown(rows, asserts);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${md}`);
  console.log(`lhci-scores: ${rows.length} report(s), ${asserts.filter((a) => !a.passed).length} assertion(s) not met`);
  return rows.length ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));

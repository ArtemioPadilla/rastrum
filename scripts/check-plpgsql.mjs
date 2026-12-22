#!/usr/bin/env node
/**
 * Compare plpgsql_check errors (TSV from scripts/plpgsql-check.sql) with
 * infra/plpgsql-check-allowlist.txt. The list may only shrink: a new error
 * fails, and so does an allowlisted error that no longer occurs.
 *
 * Usage: node scripts/check-plpgsql.mjs <errors.tsv>
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** "signature | sqlstate | message" — stable across applies. */
export function errorKeys(tsv) {
  return [...new Set(tsv.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [sig, state, ...msg] = l.split('\t');
    return `${sig} | ${state} | ${msg.join(' ').trim()}`;
  }))];
}

export function readAllowlist(text) {
  return new Set(text.split('\n').map((l) => l.replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim()).filter(Boolean));
}

export function compare(keys, allow) {
  return { fresh: keys.filter((k) => !allow.has(k)), stale: [...allow].filter((k) => !keys.includes(k)) };
}

function main() {
  const tsvPath = process.argv[2];
  if (!tsvPath) { console.error('usage: check-plpgsql.mjs <errors.tsv>'); process.exit(2); }
  const keys = errorKeys(readFileSync(tsvPath, 'utf8'));
  const allowPath = join(ROOT, 'infra/plpgsql-check-allowlist.txt');
  const allow = readAllowlist(existsSync(allowPath) ? readFileSync(allowPath, 'utf8') : '');
  const { fresh, stale } = compare(keys, allow);
  console.log(`plpgsql_check: ${keys.length} errors (${keys.length - fresh.length} allowlisted)`);
  for (const k of fresh) console.log(`::error file=docs/specs/infra/supabase-schema.sql::plpgsql_check: ${k}`);
  for (const k of stale) console.log(`::error file=infra/plpgsql-check-allowlist.txt::no longer fails, remove it: ${k}`);
  if (fresh.length || stale.length) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

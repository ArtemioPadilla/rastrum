/**
 * Finds class lists that hold a token with a space in it, the shape that
 * made `classList.add(...list)` throw (InvalidCharacterError) and left the
 * reaction and follow buttons without their click handlers. Used by
 * tests/unit/classlist-tokens.test.ts.
 *
 * Flagged:
 *   - a string literal with whitespace passed straight to classList.add /
 *     remove / toggle / replace / contains;
 *   - an array of class names (every element a string literal that looks
 *     like Tailwind classes) where some elements are single tokens and
 *     others hold several: a list meant for classList, with one entry
 *     that was not split.
 * Arrays whose entries are all multi-class strings (joined into className)
 * are left alone.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { API, ScriptKind } from 'typescript/sync';
import { SyntaxKind } from 'typescript/ast';
import { astroSources } from '../check-client-schema-contract.mjs';

const CLASS_LIST_METHODS = new Set(['add', 'remove', 'toggle', 'replace', 'contains']);
// A Tailwind-looking token: has a '-' or a variant ':' (text-zinc-600,
// dark:bg-x), or is one of the bare utilities. Plain words ("whole plant")
// are not classes.
const BARE = new Set(['hidden', 'flex', 'grid', 'block', 'inline', 'contents', 'border', 'rounded', 'shadow',
  'underline', 'italic', 'truncate', 'relative', 'absolute', 'fixed', 'sticky', 'static', 'invisible', 'visible',
  'grow', 'shrink', 'uppercase', 'lowercase', 'capitalize', 'transition', 'container', 'ring', 'outline', 'sr-only']);
const TOKEN = /^!?[a-z0-9[\]._%#()/-]*$/i;
const classy = (s) => s.trim() !== '' && s.trim().split(/\s+/).every((t) => {
  const base = t.split(':').pop() ?? '';
  return TOKEN.test(base) && (t.includes(':') || base.includes('-') || BARE.has(base));
});
const STRINGS = new Set([SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral]);

let api = null;
export function closeParser() { api?.close(); api = null; }

/** Problems in one TS/JS source: { line, text, why }. */
export function findSpacedClassTokens(code, lineOffset = 1) {
  api ??= new API({ cwd: process.cwd() });
  const r = api.createSourceFile('/c.ts', code, { scriptKind: ScriptKind.TS });
  const sf = r.sourceFile;
  const out = [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + lineOffset;
  const visit = (n) => {
    if (n.kind === SyntaxKind.CallExpression && n.expression.kind === SyntaxKind.PropertyAccessExpression
        && CLASS_LIST_METHODS.has(n.expression.name.text)
        && n.expression.expression.kind === SyntaxKind.PropertyAccessExpression
        && n.expression.expression.name.text === 'classList') {
      for (const a of n.arguments) {
        if (STRINGS.has(a.kind) && /\s/.test(a.text)) out.push({ line: lineOf(a), text: a.text, why: 'classList argument with a space' });
      }
    }
    if (n.kind === SyntaxKind.ArrayLiteralExpression && n.elements.length >= 2
        && n.elements.every((e) => STRINGS.has(e.kind) && classy(e.text))) {
      const multi = n.elements.filter((e) => /\s/.test(e.text));
      if (multi.length > 0 && multi.length < n.elements.length) {
        for (const e of multi) out.push({ line: lineOf(e), text: e.text, why: 'class list entry with a space' });
      }
    }
    n.forEachChild(visit);
  };
  try { visit(sf); } finally { r.dispose(); }
  return out;
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() && /\.(ts|astro)$/.test(e.name) && !/\.(test|spec|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Every problem under src/, with file and line. */
export function scanSrc(root) {
  const out = [];
  for (const abs of walk(join(root, 'src'))) {
    const file = relative(root, abs).split('\\').join('/');
    const text = readFileSync(abs, 'utf8');
    const sources = abs.endsWith('.astro') ? astroSources(text) : [{ code: text, line: 1 }];
    for (const s of sources) for (const p of findSpacedClassTokens(s.code, s.line)) out.push({ file, ...p });
  }
  return out;
}

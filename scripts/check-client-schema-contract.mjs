#!/usr/bin/env node
/**
 * Client <-> schema contract check (db-validate, contracts job).
 *
 * Every supabase-js call in src/ and supabase/functions/ —
 * .from(t).select/insert/update/upsert/delete + filters, and .rpc(fn, args) —
 * is checked against the catalog of the database the schema was just applied
 * to (scripts/client-schema-catalog.sql):
 *
 *   - the table/view exists; selected, filtered, inserted and updated columns
 *     exist; embedded relations resolve through a foreign key;
 *   - string literals written to a column with a CHECK (... IN ...) list or an
 *     enum type are allowed values;
 *   - onConflict names the columns of a NON-partial unique index (PostgREST's
 *     ON CONFLICT cannot use a partial one);
 *   - the RPC exists, every named argument is a parameter, and every
 *     parameter without a default is passed;
 *   - from src/ (the browser, signed-in role `authenticated`): the role may
 *     select/insert/update/delete the table and columns and execute the RPC.
 *
 * Calls that cannot be read statically (dynamic table name, a select list
 * built at run time, spread arguments) are counted as unresolvable and not
 * judged. Today's known failures live in infra/client-schema-contract-
 * allowlist.txt; the list may only shrink: a new failure fails the job, and
 * so does an entry that no longer fails (remove it).
 *
 * Usage: node scripts/check-client-schema-contract.mjs <catalog.json>
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// The project's TypeScript 7: typescript/sync parses through the native
// compiler, typescript/ast has the node guards.
import { API, ScriptKind } from 'typescript/sync';
import * as is from 'typescript/ast/is';
import { NodeFlags, SyntaxKind } from 'typescript/ast';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Guards are null-safe: TypeScript 7 leaves optional children (an anonymous
// function's name, …) undefined.
const guards = Object.fromEntries(Object.entries(is)
  .filter(([k, f]) => k.startsWith('is') && typeof f === 'function')
  .map(([k, f]) => [k, (node) => node != null && f(node)]));

const ts = {
  ...guards,
  isParameter: guards.isParameterDeclaration,
  NodeFlags,
  forEachChild: (node, fn) => node.forEachChild(fn),
};

let api = null;
function parse(fileName, code, fn) {
  api ??= new API({ cwd: ROOT });
  const retained = api.createSourceFile(`/${fileName}.ts`, code, { scriptKind: ScriptKind.TS });
  try { return fn(retained.sourceFile); } finally { retained.dispose(); }
}

/** Stop the parser process; the next parse starts it again. */
export function closeParser() {
  api?.close();
  api = null;
}

const FILTER_METHODS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'likeAllOf', 'likeAnyOf', 'ilikeAllOf', 'ilikeAnyOf',
  'is', 'in', 'contains', 'containedBy', 'rangeGt', 'rangeGte', 'rangeLt', 'rangeLte', 'rangeAdjacent',
  'overlaps', 'textSearch', 'not', 'filter', 'order',
]);
const WRITE_METHODS = new Set(['insert', 'update', 'upsert']);
const NON_DB_RECEIVERS = /^(Array|Buffer|Uint8Array|Int8Array|Uint16Array|Int16Array|Uint32Array|Int32Array|Float32Array|Float64Array|Object|Set|Map|String|Observable|Rx)$/;

// ─────────────────────────── source → calls ───────────────────────────

/**
 * Script bodies of an .astro file: frontmatter and every real <script> block.
 * Astro source, not untrusted HTML: this only finds the script bodies. A tag's
 * attributes may hold {expressions} with `>` in them, so the opening tag is
 * scanned with brace and quote depth; `<script` inside the frontmatter or a
 * script body is text, not a tag.
 */
export function astroSources(text) {
  const out = [];
  const lower = text.toLowerCase();
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  let pos = 0;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) { out.push({ code: fm[1], line: 2 }); pos = fm[0].length; }
  for (;;) {
    const open = lower.indexOf('<script', pos);
    if (open < 0) break;
    const after = lower[open + 7];
    if (after !== undefined && !/[\s/>]/.test(after)) { pos = open + 7; continue; }
    let i = open + 7, depth = 0, quote = '';
    for (; i < text.length; i++) {
      const ch = text[i];
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'" || (ch === '`' && depth > 0)) quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth <= 0) break;
    }
    if (i >= text.length) break;
    const attrs = text.slice(open + 7, i);
    if (attrs.trimEnd().endsWith('/')) { pos = i + 1; continue; }
    const start = i + 1;
    const end = lower.indexOf('</script', start);
    if (end < 0) break;
    pos = end + 8;
    if (/type=["'](application\/(ld\+)?json|text\/template)["']/i.test(attrs)) continue;
    out.push({ code: text.slice(start, end), line: lineAt(start) });
  }
  return out;
}

function stringValue(node, consts) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node) && consts.has(node.text)) return consts.get(node.text);
  if (ts.isParenthesizedExpression(node)) return stringValue(node.expression, consts);
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const value = stringValue(span.expression, consts);
      if (value === undefined) return undefined;
      out += value + span.literal.text;
    }
    return out;
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) return stringValue(node.expression, consts);
  return undefined;
}

/** Marks a part of a string the source builds at run time. */
export const HOLE = '\u0001';

/**
 * A string built from literals, consts, template spans and `+`, with each part
 * that cannot be read statically replaced by HOLE (so a filter's structure can
 * be checked even when its values come from the user).
 */
function stringWithHoles(node, consts) {
  if (!node) return HOLE;
  const known = stringValue(node, consts);
  if (known !== undefined) return known;
  if (ts.isParenthesizedExpression(node)) return stringWithHoles(node.expression, consts);
  if (ts.isAsExpression(node)) return stringWithHoles(node.expression, consts);
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) out += stringWithHoles(span.expression, consts) + span.literal.text;
    return out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) {
    return stringWithHoles(node.left, consts) + stringWithHoles(node.right, consts);
  }
  return HOLE;
}

/**
 * const X = 'a, b' / `a, b` / ['a','b'].join(', ') declared in the same source.
 * Only a `const` whose name is bound nowhere else in the file is folded, so
 * scoping can't pick the wrong value; anything else stays unresolved.
 */
function collectConsts(sf) {
  const consts = new Map();
  const bindings = new Map();
  const countBinding = (n) => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) {
      bindings.set(n.name.text, (bindings.get(n.name.text) ?? 0) + 1);
    }
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) {
      bindings.set(n.name.text, (bindings.get(n.name.text) ?? 0) + 1);
    }
    ts.forEachChild(n, countBinding);
  };
  countBinding(sf);
  const isUniqueConst = (n) => ts.isVariableDeclarationList(n.parent)
    && (n.parent.flags & ts.NodeFlags.Const) !== 0 && bindings.get(n.name.text) === 1;
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isUniqueConst(n)) {
      const init = n.initializer;
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) consts.set(n.name.text, init.text);
      // src/lib/member-name.ts: ', display_name' or nothing. Check the longer form.
      else if (ts.isAwaitExpression(init) && ts.isCallExpression(init.expression)
        && ts.isIdentifier(init.expression.expression) && init.expression.expression.text === 'nameColumn') {
        consts.set(n.name.text, ', display_name');
      }
      else if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)
        && init.expression.name.text === 'join' && ts.isArrayLiteralExpression(init.expression.expression)) {
        const parts = init.expression.expression.elements.map((e) => stringValue(e, consts));
        const sep = init.arguments[0] ? stringValue(init.arguments[0], consts) : ',';
        if (parts.every((p) => p !== undefined) && sep !== undefined) consts.set(n.name.text, parts.join(sep));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return consts;
}

/** An object literal's top-level keys, string-literal values, and whether it has a spread. */
function objectShape(node, consts) {
  if (!node) return null;
  if (ts.isArrayLiteralExpression(node)) {
    const shapes = node.elements.map((e) => objectShape(e, consts));
    if (!shapes.length || shapes.some((s) => !s)) return null;
    const keys = new Map();
    let spread = false;
    for (const s of shapes) { for (const [k, v] of s.keys) if (!keys.has(k) || v !== undefined) keys.set(k, v); spread ||= s.spread; }
    return { keys, spread };
  }
  if (!ts.isObjectLiteralExpression(node)) return null;
  const keys = new Map();
  let spread = false;
  for (const p of node.properties) {
    if (ts.isSpreadAssignment(p)) { spread = true; continue; }
    if (ts.isShorthandPropertyAssignment(p)) { keys.set(p.name.text, undefined); continue; }
    if (ts.isPropertyAssignment(p)) {
      const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
      if (!name) { spread = true; continue; }
      keys.set(name, stringValue(p.initializer, consts));
    }
  }
  return { keys, spread };
}

/** The chain of method calls hanging off a .from(...) or .rpc(...) root. */
function rootOf(call) {
  // Walk down a.b(...).c(...) to the innermost call whose method is from/rpc.
  let cur = call;
  while (cur && ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const name = cur.expression.name.text;
    if (name === 'from' || name === 'rpc') return cur;
    cur = cur.expression.expression;
  }
  return null;
}

function receiverText(call, sf) {
  return call.expression.expression.getText(sf);
}

/**
 * Extract supabase-js calls from one TS source. Returns
 * [{ kind: 'table'|'rpc', target, line, ops: [...] , unresolved?: reason }]
 */
export function extractCalls(code, fileName, lineOffset = 1) {
  return parse(fileName, code, (sf) => extractFrom(sf, lineOffset));
}

function extractFrom(sf, lineOffset) {
  const consts = collectConsts(sf);
  const roots = new Map(); // root call node -> record
  const unlinked = [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + lineOffset;

  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const root = rootOf(n);
      // .or() on a query kept in a variable (q = q.or(...)): its table is not
      // in this chain, so it is recorded as one that cannot be read.
      if (!root && method === 'or' && n.arguments.length >= 1) {
        unlinked.push({ kind: 'table', target: undefined, line: lineOf(n), unresolved: 'or() on a query built elsewhere', ops: [{ method: 'or', line: lineOf(n), expr: HOLE }] });
      }
      if (root) {
        let rec = roots.get(root);
        if (!rec) {
          const rootMethod = root.expression.name.text;
          const recv = receiverText(root, sf);
          const last = recv.split('.').pop()?.replace(/\(.*$/, '') ?? '';
          if (rootMethod === 'from' && (NON_DB_RECEIVERS.test(last) || /\bstorage$/.test(recv))) {
            rec = null;
          } else if (rootMethod === 'from' && /\.schema\(/.test(recv) && !/\.schema\(\s*['"]public['"]\s*\)/.test(recv)) {
            rec = null; // another schema
          } else {
            const target = stringValue(root.arguments[0], consts);
            rec = { kind: rootMethod === 'rpc' ? 'rpc' : 'table', target, line: lineOf(root), ops: [] };
            if (target === undefined) rec.unresolved = `${rootMethod}() target is not a literal`;
            if (rootMethod === 'rpc') {
              const a = root.arguments[1];
              if (!a) rec.args = { keys: new Map(), spread: false };
              else {
                const shape = objectShape(a, consts);
                if (shape) rec.args = shape; else rec.argsUnknown = true;
              }
            }
          }
          roots.set(root, rec);
        }
        if (rec && n !== root) {
          const op = { method, line: lineOf(n) };
          if (method === 'select') {
            const s = n.arguments[0] === undefined ? '*' : stringValue(n.arguments[0], consts);
            if (s === undefined) op.unresolved = 'select list is not a literal'; else op.select = s;
          } else if (WRITE_METHODS.has(method)) {
            const shape = objectShape(n.arguments[0], consts);
            if (shape) op.row = shape; else op.unresolved = `${method}() row is not an object literal`;
            const opts = objectShape(n.arguments[1], consts);
            const oc = opts?.keys.get('onConflict');
            if (opts?.keys.has('onConflict')) {
              if (oc === undefined) op.onConflictUnknown = true; else op.onConflict = oc;
            }
          } else if (FILTER_METHODS.has(method)) {
            const c = stringValue(n.arguments[0], consts);
            if (c !== undefined) op.column = c;
            if (method === 'order' || method === 'not' || method === 'filter') op.filterKind = method;
          } else if (method === 'or') {
            op.expr = stringWithHoles(n.arguments[0], consts);
            const opts = objectShape(n.arguments[1], consts);
            const ref = opts?.keys.get('referencedTable') ?? opts?.keys.get('foreignTable');
            if (opts?.keys.has('referencedTable') || opts?.keys.has('foreignTable')) op.referencedTable = ref ?? HOLE;
          } else if (method === 'match') {
            const shape = objectShape(n.arguments[0], consts);
            if (shape) op.columns = [...shape.keys.keys()];
          } else if (method === 'delete') {
            op.delete = true;
          } else {
            return ts.forEachChild(n, visit); // range, limit, single, … carry no columns
          }
          rec.ops.push(op);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...[...roots.values()].filter(Boolean), ...unlinked].map((r) => ({ ...r, ops: r.ops.sort((a, b) => a.line - b.line) }));
}

// ─────────────────────────── or() logic trees ───────────────────────────

const OR_OPERATORS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'is', 'isdistinct', 'in',
  'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj', 'fts', 'plfts', 'phfts', 'wfts',
]);

/** Split at commas outside parentheses, braces and double quotes. */
function splitLogic(s) {
  const out = []; let depth = 0, quoted = false, cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && quoted) { cur += ch + (s[i + 1] ?? ''); i++; continue; }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '(' || ch === '{')) depth++;
    else if (!quoted && (ch === ')' || ch === '}')) depth--;
    if (ch === ',' && depth === 0 && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return { parts: out, balanced: depth === 0 && !quoted };
}

/**
 * Parse a PostgREST logic tree as supabase-js .or() sends it: branches
 * `column.[not.]operator.value` and nested `[not.]and(...)` / `or(...)`.
 * Returns the columns named, the errors PostgREST would answer 400 to (a
 * cast or a malformed branch), and the branches whose column or operator is
 * built at run time (HOLE) and so cannot be judged.
 */
export function parseLogicTree(expr) {
  const columns = [], errors = [];
  let unresolved = 0;
  const walk = (text) => {
    const { parts, balanced } = splitLogic(text);
    if (!balanced) { errors.push(`unbalanced parentheses or quotes in "${text}"`); return; }
    for (const raw of parts) {
      const part = raw.trim();
      if (!part) { errors.push('empty branch'); continue; }
      const nested = /^(?:not\.)?(and|or)\((.*)\)$/s.exec(part);
      if (nested) { walk(nested[2]); continue; }
      const dot = part.indexOf('.');
      if (dot <= 0) { if (part.includes(HOLE)) unresolved++; else errors.push(`branch "${part}" has no operator`); continue; }
      const column = part.slice(0, dot);
      let rest = part.slice(dot + 1);
      if (column.includes(HOLE)) { unresolved++; continue; }
      if (column.includes('::')) { errors.push(`cast in "${column}": or() filters cannot cast a column`); continue; }
      if (!/^[A-Za-z_]\w*(->>?[\w'"-]+)*$/.test(column)) { errors.push(`"${column}" is not a column`); continue; }
      if (rest.startsWith('not.')) rest = rest.slice(4);
      const opDot = rest.indexOf('.');
      // like(any)/like(all), fts(english)/plfts(spanish): the modifier is not the operator.
      const op = (opDot < 0 ? rest : rest.slice(0, opDot)).replace(/\([^)]*\)$/, '');
      if (op.includes(HOLE)) { unresolved++; continue; }
      if (!OR_OPERATORS.has(op) || opDot < 0) { errors.push(`"${part}" has no known operator`); continue; }
      columns.push(column.split(/->>?/)[0]);
    }
  };
  if (expr === HOLE) unresolved++;
  else walk(expr);
  return { columns, errors, unresolved };
}

/** or() expressions in these calls whose structure is built at run time. */
export function unresolvedOrCount(calls) {
  let n = 0;
  for (const c of calls) for (const op of c.ops) {
    if (op.method !== 'or') continue;
    if (op.referencedTable === HOLE) { n++; continue; }
    n += parseLogicTree(op.expr).unresolved;
  }
  return n;
}

// ─────────────────────────── select-list parsing ───────────────────────────

/** Split a PostgREST select list at top-level commas. */
function splitTop(s) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * Parse one select list into { columns: [name], embeds: [{ spec, inner }], unknown: [token] }.
 * Handles alias:col, col::cast, col->path, *, count, agg(), alias:rel!hint!inner(...), ...rel(...).
 */
export function parseSelect(list) {
  const res = { columns: [], embeds: [], unknown: [] };
  for (let tok of splitTop(list.replace(/\s+/g, ' '))) {
    if (tok.startsWith('...')) tok = tok.slice(3);
    if (tok === '*' || /^count(\(\))?$/.test(tok)) continue;
    const emb = tok.match(/^(?:([A-Za-z_][\w]*)\s*:\s*)?([A-Za-z_][\w]*)((?:![\w]+)*)\s*\(([\s\S]*)\)$/);
    if (emb) {
      const hints = emb[3] ? emb[3].split('!').filter(Boolean) : [];
      res.embeds.push({ name: emb[2], hints, inner: emb[4] });
      continue;
    }
    // alias:expr
    let expr = tok.includes(':') && !tok.includes('::') ? tok.split(':').slice(1).join(':') : tok;
    if (/^[A-Za-z_]\w*\s*:[^:]/.test(tok)) expr = tok.replace(/^[A-Za-z_]\w*\s*:/, '');
    expr = expr.trim().replace(/::[\w\s[\]]+$/, '');
    expr = expr.replace(/\.(sum|avg|min|max|count)\(\)$/, '');
    let base = expr.split(/->>?/)[0].trim();
    const quoted = base.match(/^"([^"]+)"$/);
    if (quoted) base = quoted[1];
    if (/^[A-Za-z_][\w]*$/.test(base)) res.columns.push(base);
    else res.unknown.push(tok);
  }
  return res;
}

// ─────────────────────────── checks ───────────────────────────

function resolveEmbed(catalog, fromRel, emb) {
  const rels = catalog.relations;
  const fks = catalog.fks;
  // name may be: a relation, an FK column of fromRel, or an FK constraint name.
  const candidates = [];
  if (rels[emb.name]) candidates.push(emb.name);
  const byCol = fks.filter((f) => f.from === fromRel && f.cols.length === 1 && f.cols[0] === emb.name).map((f) => f.to);
  const byName = fks.filter((f) => f.name === emb.name).map((f) => (f.from === fromRel ? f.to : f.from));
  candidates.push(...byCol, ...byName);
  if (!candidates.length) return null;
  const target = candidates[0];
  // Hints (!fk / !inner / !left) may name a constraint or a column; only check they exist when not join modifiers.
  for (const h of emb.hints) {
    if (h === 'inner' || h === 'left') continue;
    const ok = fks.some((f) => f.name === h || (f.cols.length === 1 && f.cols[0] === h));
    if (!ok) return { target, badHint: h };
  }
  // A relation reachable from fromRel (either direction), or a view: views lose FK metadata
  // in our catalog, so accept any existing relation when fromRel is a view.
  const linked = fks.some((f) => (f.from === fromRel && f.to === target) || (f.to === fromRel && f.from === target));
  const fromIsTable = ['r', 'p'].includes(rels[fromRel]?.kind);
  if (!linked && fromIsTable && rels[target] && ['r', 'p'].includes(rels[target].kind)) return { target, noLink: true };
  return { target };
}

function checkSelect(catalog, rel, list, out, ctx, depth = 0) {
  const relInfo = catalog.relations[rel];
  if (!relInfo) return;
  const p = parseSelect(list);
  for (const c of p.columns) {
    const col = relInfo.columns?.[c];
    if (!col) { out.push({ ...ctx, code: 'unknown-column', detail: `${rel}.${c}` }); continue; }
    if (ctx.browser && col.auth && !col.auth.select) out.push({ ...ctx, code: 'no-select-grant', detail: `${rel}.${c}` });
  }
  for (const u of p.unknown) ctx.unresolved?.push(`${rel}: select token ${u}`);
  for (const e of p.embeds) {
    const r = resolveEmbed(catalog, rel, e);
    if (!r) { out.push({ ...ctx, code: 'unknown-embed', detail: `${rel} -> ${e.name}` }); continue; }
    if (r.badHint) { out.push({ ...ctx, code: 'unknown-embed-hint', detail: `${rel} -> ${e.name}!${r.badHint}` }); continue; }
    if (r.noLink) { out.push({ ...ctx, code: 'embed-without-fk', detail: `${rel} -> ${r.target}` }); continue; }
    if (depth < 5) checkSelect(catalog, r.target, e.inner, out, ctx, depth + 1);
  }
}

function sameSet(a, b) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

export function checkCall(call, catalog, file, unresolved = []) {
  const out = [];
  const browser = file.startsWith('src/');
  const base = { file, line: call.line, target: call.target, browser, unresolved };
  if (call.unresolved) { unresolved.push(`${file}:${call.line} ${call.unresolved}`); return out; }

  if (call.kind === 'rpc') {
    const overloads = catalog.functions[call.target];
    if (!overloads) { out.push({ ...base, code: 'unknown-rpc', detail: call.target }); return out; }
    if (call.argsUnknown) { unresolved.push(`${file}:${call.line} rpc ${call.target} args not a literal`); return out; }
    const given = [...call.args.keys.keys()];
    const fits = overloads.filter((o) => {
      const inNames = o.argnames.filter((_, i) => !o.argmodes.length || ['i', 'b', 'v'].includes(o.argmodes[i]));
      const required = inNames.slice(0, o.nargs - o.ndefaults);
      if (!given.every((g) => inNames.includes(g))) return false;
      return call.args.spread || required.every((r) => given.includes(r));
    });
    if (!fits.length) {
      const o = overloads[0];
      const inNames = o.argnames.filter((_, i) => !o.argmodes.length || ['i', 'b', 'v'].includes(o.argmodes[i]));
      out.push({ ...base, code: 'rpc-args', detail: `${call.target}(${given.join(', ')}) vs (${inNames.join(', ')})` });
    } else if (browser && !fits.some((o) => o.auth)) {
      out.push({ ...base, code: 'no-execute-grant', detail: call.target });
    }
    return out;
  }

  const rel = catalog.relations[call.target];
  if (!rel) { out.push({ ...base, code: 'unknown-relation', detail: call.target }); return out; }
  // Filters may name an embedded resource of this call's select
  // (.not('media_files', 'is', null)), by relation name or alias.
  const embedNames = new Set();
  for (const op of call.ops) {
    if (op.select === undefined) continue;
    for (const tok of splitTop(op.select.replace(/\s+/g, ' '))) {
      const m = tok.replace(/^\.\.\./, '').match(/^(?:([A-Za-z_]\w*)\s*:\s*)?([A-Za-z_]\w*)(?:![\w]+)*\s*\(/);
      if (m) { if (m[1]) embedNames.add(m[1]); embedNames.add(m[2]); }
    }
  }
  for (const op of call.ops) {
    const ctx = { ...base, line: op.line, method: op.method };
    if (op.unresolved) { unresolved.push(`${file}:${op.line} ${call.target}: ${op.unresolved}`); continue; }
    if (op.select !== undefined) {
      if (browser && rel.auth && !rel.auth.select && !Object.values(rel.columns ?? {}).some((c) => c.auth?.select)) {
        out.push({ ...ctx, code: 'no-select-grant', detail: call.target });
      }
      checkSelect(catalog, call.target, op.select, out, ctx);
    }
    if (op.column !== undefined) {
      const name = op.column.split(/->>?/)[0].trim();
      // Filters on an embedded resource (rel.col) and or() lists are not checked here.
      if (!name.includes('.') && /^[A-Za-z_]\w*$/.test(name) && !rel.columns?.[name] && !embedNames.has(name)) {
        out.push({ ...ctx, code: 'unknown-column', detail: `${call.target}.${name} (${op.method})` });
      }
    }
    for (const c of op.columns ?? []) {
      if (!rel.columns?.[c]) out.push({ ...ctx, code: 'unknown-column', detail: `${call.target}.${c} (match)` });
    }
    if (op.method === 'or') {
      const tree = parseLogicTree(op.expr);
      for (const e of tree.errors) out.push({ ...ctx, code: 'or-filter', detail: `${call.target}: ${e}` });
      if (tree.unresolved) unresolved.push(`${file}:${op.line} ${call.target}: or() built at run time`);
      // On a referenced (embedded) table the columns are that table's.
      const onRel = op.referencedTable === undefined ? rel : catalog.relations[op.referencedTable];
      if (op.referencedTable !== undefined && !onRel) {
        unresolved.push(`${file}:${op.line} ${call.target}: or() on referenced table ${op.referencedTable === HOLE ? '(run time)' : op.referencedTable}`);
      } else {
        const name = op.referencedTable ?? call.target;
        for (const col of tree.columns) {
          if (!onRel.columns?.[col]) out.push({ ...ctx, code: 'unknown-column', detail: `${name}.${col} (or)` });
        }
      }
    }
    if (op.row) {
      if (op.row.spread) unresolved.push(`${file}:${op.line} ${call.target}: ${op.method} row has a spread`);
      for (const [k, v] of op.row.keys) {
        const col = rel.columns?.[k];
        if (!col) { out.push({ ...ctx, code: 'unknown-column', detail: `${call.target}.${k} (${op.method})` }); continue; }
        const allowed = col.enum ?? col.check;
        if (typeof v === 'string' && allowed && !allowed.includes(v)) {
          out.push({ ...ctx, code: 'value-not-allowed', detail: `${call.target}.${k} = '${v}'` });
        }
        if (browser) {
          const need = op.method === 'update' ? ['update'] : op.method === 'upsert' ? ['insert', 'update'] : ['insert'];
          for (const n of need) if (col.auth && !col.auth[n]) out.push({ ...ctx, code: `no-${n}-grant`, detail: `${call.target}.${k}` });
        }
      }
      if (op.onConflictUnknown) unresolved.push(`${file}:${op.line} ${call.target}: onConflict not a literal`);
      if (op.method === 'upsert' && op.onConflict !== undefined) {
        const cols = op.onConflict.split(',').map((x) => x.trim()).filter(Boolean);
        const uniques = rel.uniques ?? [];
        const ok = uniques.some((u) => !u.partial && !u.expr && sameSet(u.cols, cols));
        if (!ok) {
          const partialOnly = uniques.some((u) => sameSet(u.cols, cols));
          out.push({ ...ctx, code: partialOnly ? 'onconflict-partial-index' : 'onconflict-no-unique', detail: `${call.target}(${cols.join(',')})` });
        }
      }
    }
    if (op.delete && browser && rel.auth && !rel.auth.delete) out.push({ ...ctx, code: 'no-delete-grant', detail: call.target });
  }
  return out;
}

// ─────────────────────────── allowlist ───────────────────────────

/** Stable key: no line numbers, so unrelated edits don't churn the allowlist. */
export function findingKey(f) {
  return `${f.file} | ${f.code} | ${f.detail}`;
}

export function readAllowlist(text) {
  return new Set(text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean));
}

/** New failures (not allowlisted) and stale allowlist entries (no longer failing). */
export function compare(findings, allow) {
  const keys = new Set(findings.map(findingKey));
  return {
    fresh: findings.filter((f) => !allow.has(findingKey(f))),
    stale: [...allow].filter((k) => !keys.has(k)),
  };
}

// ─────────────────────────── CLI ───────────────────────────

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(p);
    return e.isFile() && /\.(ts|astro|mjs|js)$/.test(e.name) && !/\.(test|spec|d)\.(ts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

export function scanRepo(root = ROOT) {
  const files = [...walk(join(root, 'src')), ...walk(join(root, 'supabase/functions'))];
  const calls = [];
  for (const abs of files) {
    const file = relative(root, abs).split('\\').join('/');
    const text = readFileSync(abs, 'utf8');
    const sources = abs.endsWith('.astro') ? astroSources(text) : [{ code: text, line: 1 }];
    for (const s of sources) for (const c of extractCalls(s.code, file, s.line)) calls.push({ ...c, file });
  }
  return calls;
}

function main() {
  const catalogPath = process.argv[2];
  if (!catalogPath) { console.error('usage: check-client-schema-contract.mjs <catalog.json>'); process.exit(2); }
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const allowPath = join(ROOT, 'infra/client-schema-contract-allowlist.txt');
  const allow = readAllowlist(existsSync(allowPath) ? readFileSync(allowPath, 'utf8') : '');
  const calls = scanRepo();
  const unresolved = [];
  const findings = calls.flatMap((c) => checkCall(c, catalog, c.file, unresolved));
  // One finding per key: the same mistake twice in a file is one entry.
  const seen = new Set();
  const unique = findings.filter((f) => { const k = findingKey(f); if (seen.has(k)) return false; seen.add(k); return true; });
  closeParser();
  const { fresh, stale } = compare(unique, allow);

  console.log(`client-schema contract: ${calls.length} calls, ${unique.length} findings (${unique.length - fresh.length} allowlisted), ${unresolved.length} not statically readable`);
  if (process.env.CONTRACT_VERBOSE) for (const u of unresolved) console.log(`  unreadable: ${u}`);
  for (const f of fresh) console.log(`::error file=${f.file},line=${f.line}::${f.code}: ${f.detail}`);
  for (const k of stale) console.log(`::error file=infra/client-schema-contract-allowlist.txt::no longer fails, remove it: ${k}`);
  if (fresh.length || stale.length) {
    console.log(`\n${fresh.length} new finding(s), ${stale.length} stale allowlist entr${stale.length === 1 ? 'y' : 'ies'}.`);
    if (fresh.length) {
      console.log('New findings (fix them; allowlist only with a reason):');
      for (const f of fresh) console.log(`  ${findingKey(f)}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

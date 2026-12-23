/**
 * Finds supabase-js queries in src/ whose result never looks at `error`, so
 * a failed load reads as "nothing here" and a failed write as success.
 * Used by tests/unit/unchecked-queries.test.ts as a ratchet.
 *
 * Every `.from(...)` / `.rpc(...)` chain is parsed with the project's
 * TypeScript (the parser the client/schema contract check uses) and its
 * result classified:
 *
 *   checked    `error` is read: destructured and used, `res.error` read, the
 *              whole result handed on (`return res`, `f(res)`), or the chain
 *              calls throwOnError()
 *   unchecked  the result is dropped (`await q;`, `void q`), only `data` /
 *              `count` is read, or `error` is destructured and never used
 *   passed     the promise itself is returned: the caller owns the error
 *   unjudged   the promise goes somewhere the parser does not follow
 *              (Promise.all, a race, a variable awaited later)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { API, ScriptKind } from 'typescript/sync';
import { SyntaxKind } from 'typescript/ast';
import { astroSources } from '../check-client-schema-contract.mjs';

const NON_DB_RECEIVERS = /^(Array|Buffer|Uint8Array|Int8Array|Uint16Array|Int16Array|Uint32Array|Int32Array|Float32Array|Float64Array|Object|Set|Map|String|Observable|Rx)$/;
const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);
const WRAPPERS = new Set([
  SyntaxKind.ParenthesizedExpression, SyntaxKind.AsExpression, SyntaxKind.NonNullExpression,
  SyntaxKind.SatisfiesExpression, SyntaxKind.TypeAssertionExpression,
]);
const FUNCTIONS = new Set([
  SyntaxKind.FunctionDeclaration, SyntaxKind.FunctionExpression, SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration, SyntaxKind.Constructor, SyntaxKind.GetAccessor, SyntaxKind.SetAccessor,
]);
/** Reading only these off a result means `error` was never looked at. */
const DATA_ONLY = new Set(['data', 'count', 'status', 'statusText']);

let api = null;
function withSource(code, fn) {
  api ??= new API({ cwd: process.cwd() });
  const r = api.createSourceFile('/q.ts', code, { scriptKind: ScriptKind.TS });
  try { return fn(r.sourceFile); } finally { r.dispose(); }
}

export function closeParser() {
  api?.close();
  api = null;
}

const k = (n) => n?.kind;
const unwrapUp = (n) => { let p = n.parent; while (p && WRAPPERS.has(p.kind)) { n = p; p = p.parent; } return { node: n, parent: p }; };

function methodName(call) {
  return k(call) === SyntaxKind.CallExpression && k(call.expression) === SyntaxKind.PropertyAccessExpression
    ? call.expression.name.text : null;
}

function isQueryRoot(call, sf) {
  const m = methodName(call);
  if (m !== 'from' && m !== 'rpc') return false;
  const recv = call.expression.expression.getText(sf);
  const last = recv.split('.').pop()?.replace(/\(.*$/, '') ?? '';
  if (m === 'from' && (NON_DB_RECEIVERS.test(last) || /\bstorage$/.test(recv))) return false;
  if (m === 'from' && /\.schema\(/.test(recv) && !/\.schema\(\s*['"]public['"]\s*\)/.test(recv)) return false;
  return true;
}

const BLOCKS = new Set([SyntaxKind.Block, SyntaxKind.SourceFile, SyntaxKind.CaseBlock, SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement, SyntaxKind.ForInStatement, SyntaxKind.CatchClause]);

/** The lexical scope a declaration lives in: its block, or the function for a parameter. */
function scopeOf(decl) {
  if (k(decl) === SyntaxKind.Parameter) return decl.parent;
  let p = decl.parent;
  while (p && !BLOCKS.has(p.kind) && !FUNCTIONS.has(p.kind)) p = p.parent;
  return p ?? decl.getSourceFile();
}

const DECLARATIONS = new Set([
  SyntaxKind.VariableDeclaration, SyntaxKind.Parameter, SyntaxKind.BindingElement,
  SyntaxKind.FunctionDeclaration, SyntaxKind.ClassDeclaration,
]);

/** An identifier that names something else: a property, a key, a declaration. */
function isNotAReference(id) {
  const p = id.parent;
  switch (k(p)) {
    case SyntaxKind.PropertyAccessExpression: return p.name === id;
    case SyntaxKind.PropertyAssignment:
    case SyntaxKind.PropertySignature:
    case SyntaxKind.PropertyDeclaration:
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.MethodSignature: return p.name === id;
    case SyntaxKind.BindingElement: return p.propertyName === id || p.name === id;
    default: return DECLARATIONS.has(k(p)) && p.name === id;
  }
}

/**
 * References to the variable `decl` declares as `name` (an Identifier): in
 * its scope, minus property names and keys, and minus any inner scope that
 * declares the same name again.
 */
function identifierUses(scope, name, declId) {
  const shadows = new Set();
  const findShadows = (n) => {
    if (k(n) === SyntaxKind.Identifier && n.text === name && n !== declId
        && DECLARATIONS.has(k(n.parent)) && n.parent.name === n) {
      const s = scopeOf(n.parent);
      if (s !== scope) shadows.add(s);
    }
    n.forEachChild(findShadows);
  };
  findShadows(scope);
  const uses = [];
  const visit = (n) => {
    if (shadows.has(n)) return;
    if (k(n) === SyntaxKind.Identifier && n.text === name && n !== declId && !isNotAReference(n)) uses.push(n);
    n.forEachChild(visit);
  };
  visit(scope);
  return uses;
}

/** A use of result `x` that may look at its error (anything but x.data / x.count). */
function readsError(use) {
  const p = use.parent;
  if (k(p) === SyntaxKind.PropertyAccessExpression && p.expression === use) return !DATA_ONLY.has(p.name.text);
  if (k(p) === SyntaxKind.ShorthandPropertyAssignment || k(p) === SyntaxKind.BindingElement) return true;
  return true; // returned, passed to a function, compared, spread…
}

function classifyBinding(target) {
  // target: a VariableDeclaration or a parameter receiving the settled result
  const name = target.name;
  if (k(name) === SyntaxKind.ObjectBindingPattern) {
    const el = name.elements.find((e) => (e.propertyName ?? e.name)?.text === 'error' || e.dotDotDotToken);
    if (!el) return 'unchecked';
    if (el.dotDotDotToken) return 'checked';
    if (k(el.name) !== SyntaxKind.Identifier) return 'checked';
    return identifierUses(scopeOf(target), el.name.text, el.name).length > 0 ? 'checked' : 'unchecked';
  }
  if (k(name) === SyntaxKind.Identifier) {
    const uses = identifierUses(scopeOf(target), name.text, name);
    return uses.some(readsError) ? 'checked' : 'unchecked';
  }
  return 'checked'; // array pattern etc.: not a supabase result shape
}

const worst = (kinds) => (kinds.includes('unchecked') ? 'unchecked'
  : kinds.length > 0 && kinds.every((x) => x === 'checked' || x === 'passed') ? 'checked' : 'unjudged');

/** An array-destructured element of `await Promise.all([...])` at `index`. */
function classifyAllElement(arrayLit, index) {
  const call = unwrapUp(arrayLit).parent;
  if (k(call) !== SyntaxKind.CallExpression || !/^Promise\.(all|allSettled)$/.test(call.expression.getText())) return 'unjudged';
  const { parent: aw } = unwrapUp(call);
  if (k(aw) !== SyntaxKind.AwaitExpression) return 'unjudged';
  const { node: n, parent: decl } = unwrapUp(aw);
  if (k(decl) !== SyntaxKind.VariableDeclaration || decl.initializer !== n) return 'unjudged';
  if (k(decl.name) !== SyntaxKind.ArrayBindingPattern) return 'unjudged';
  const el = decl.name.elements[index];
  if (!el || k(el) === SyntaxKind.OmittedExpression) return 'unchecked';
  if (el.dotDotDotToken) return 'unjudged';
  return classifyBinding(el);
}

/** A chain kept in a variable (`let q = sb.from(...)`): judged where it is awaited. */
function classifyStoredQuery(decl) {
  if (k(decl.name) !== SyntaxKind.Identifier) return 'unjudged';
  const kinds = [];
  for (const use of identifierUses(scopeOf(decl), decl.name.text, decl.name)) {
    const { parent } = unwrapUp(use);
    if (k(parent) === SyntaxKind.AwaitExpression) kinds.push(classifySettled(parent));
    else if (k(parent) === SyntaxKind.ReturnStatement) kinds.push('passed');
  }
  return worst(kinds);
}

/** Classifies what happens to a settled result held by `node` (an await, or a chain). */
function classifySettled(node) {
  let { node: n, parent: p } = unwrapUp(node);
  while (k(p) === SyntaxKind.ConditionalExpression && p.condition !== n) ({ node: n, parent: p } = unwrapUp(p));
  switch (k(p)) {
    case SyntaxKind.VariableDeclaration: return p.initializer === n ? classifyBinding(p) : 'unjudged';
    case SyntaxKind.ExpressionStatement:
    case SyntaxKind.VoidExpression: return 'unchecked';
    case SyntaxKind.PropertyAccessExpression:
      return p.expression === n ? (DATA_ONLY.has(p.name.text) ? 'unchecked' : 'checked') : 'unjudged';
    case SyntaxKind.ReturnStatement:
    case SyntaxKind.CallExpression:
    case SyntaxKind.ShorthandPropertyAssignment:
    case SyntaxKind.PropertyAssignment: return 'checked'; // handed on whole
    case SyntaxKind.BinaryExpression: return 'unjudged';
    default: return 'unjudged';
  }
}

function classifyChain(root) {
  // Climb the method chain; stop at then/catch/finally.
  let top = root;
  let throws = false;
  for (;;) {
    const pa = top.parent;
    if (k(pa) !== SyntaxKind.PropertyAccessExpression || pa.expression !== top) break;
    const call = pa.parent;
    if (k(call) !== SyntaxKind.CallExpression || call.expression !== pa) break;
    const m = pa.name.text;
    if (PROMISE_METHODS.has(m)) {
      if (m !== 'then') return 'unjudged';
      if (call.arguments.length > 1) return 'checked';
      const cb = call.arguments[0];
      if (!cb || !FUNCTIONS.has(cb.kind)) return 'unjudged';
      const param = cb.parameters[0];
      if (!param) return 'unchecked';
      return classifyBinding(param);
    }
    if (m === 'throwOnError') throws = true;
    top = call;
  }
  if (throws) return 'checked';
  const { node, parent } = unwrapUp(top);
  if (k(parent) === SyntaxKind.AwaitExpression) return classifySettled(parent);
  if (k(parent) === SyntaxKind.ReturnStatement) return 'passed';
  if (k(parent) === SyntaxKind.ArrowFunction && parent.body === node) return 'passed';
  if (k(parent) === SyntaxKind.ExpressionStatement || k(parent) === SyntaxKind.VoidExpression) return 'unchecked';
  if (k(parent) === SyntaxKind.VariableDeclaration && parent.initializer === node) return classifyStoredQuery(parent);
  if (k(parent) === SyntaxKind.ArrayLiteralExpression) return classifyAllElement(parent, parent.elements.indexOf(node));
  if (k(parent) === SyntaxKind.ConditionalExpression && parent.condition !== node) {
    let { node: n, parent: p } = unwrapUp(parent);
    while (k(p) === SyntaxKind.ConditionalExpression && p.condition !== n) ({ node: n, parent: p } = unwrapUp(p));
    if (k(p) === SyntaxKind.VariableDeclaration && p.initializer === n) return classifyStoredQuery(p);
    if (k(p) === SyntaxKind.AwaitExpression) return classifySettled(p);
    if (k(p) === SyntaxKind.ArrayLiteralExpression) return classifyAllElement(p, p.elements.indexOf(n));
  }
  return 'unjudged';
}

/** Classified queries of one TS/JS source. */
export function classifyQueries(code, lineOffset = 1) {
  return withSource(code, (sf) => {
    const out = [];
    const visit = (n) => {
      if (k(n) === SyntaxKind.CallExpression && isQueryRoot(n, sf)) {
        out.push({
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + lineOffset,
          kind: classifyChain(n),
        });
      }
      n.forEachChild(visit);
    };
    visit(sf);
    return out;
  });
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() && /\.(ts|astro)$/.test(e.name) && !/\.(test|spec|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Every query under src/, with file and line. */
export function scanSrc(root) {
  return scanDir(root, 'src');
}

/** Every query under supabase/functions/ (not the vendored packages), with file and line. */
export function scanFunctions(root) {
  return scanDir(root, 'supabase/functions').filter((q) => !q.file.startsWith('supabase/functions/_vendor/'));
}

function scanDir(root, dir) {
  const out = [];
  for (const abs of walk(join(root, dir))) {
    const file = relative(root, abs).split('\\').join('/');
    const text = readFileSync(abs, 'utf8');
    const sources = abs.endsWith('.astro') ? astroSources(text) : [{ code: text, line: 1 }];
    for (const s of sources) for (const q of classifyQueries(s.code, s.line)) out.push({ file, ...q });
  }
  return out;
}

/** file -> number of unchecked queries. */
export function uncheckedByFile(queries) {
  const m = {};
  for (const q of queries) if (q.kind === 'unchecked') m[q.file] = (m[q.file] ?? 0) + 1;
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b)));
}

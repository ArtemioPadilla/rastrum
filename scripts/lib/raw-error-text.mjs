/**
 * Finds places that put an error's own text on a page: `err.message`,
 * `errorMessage(err)` or `String(err)` (or a local variable holding one)
 * flowing into textContent / innerHTML / innerText, insertAdjacentHTML, a
 * toast, alert(), or a set…Error / set…Status / setNodeState call. Visitors
 * get a translated sentence; the error's code goes to the console
 * (src/lib/load-error.ts). The console (admin surfaces) is out of scope.
 * Used by tests/unit/raw-error-text.test.ts as a ratchet.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { API, ScriptKind } from 'typescript/sync';
import { SyntaxKind } from 'typescript/ast';
import { astroSources } from '../check-client-schema-contract.mjs';

const ERRORISH = /^(?:e|err|error|ex|exc|reason|cause)$|(?:Err|Error)$/;
const WRAPPERS = new Set([
  SyntaxKind.ParenthesizedExpression, SyntaxKind.AsExpression, SyntaxKind.NonNullExpression,
  SyntaxKind.SatisfiesExpression, SyntaxKind.TypeAssertionExpression,
]);
const FUNCTIONS = new Set([
  SyntaxKind.FunctionDeclaration, SyntaxKind.FunctionExpression, SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration, SyntaxKind.Constructor, SyntaxKind.GetAccessor, SyntaxKind.SetAccessor,
]);
const DOM_SINKS = new Set(['textContent', 'innerHTML', 'innerText', 'outerHTML']);
const CALL_SINK = /^(?:showToast|toast|alert|setNodeState|insertAdjacentHTML|set\w*(?:Error|Status|Warn|Warning|Message|Msg))$/;
const CONSOLE_PATH = /(?:^|\/)(?:Console[A-Z]\w*|Admin[A-Z]\w*)\.astro$|\/(?:console|consola|admin)\/|\/lib\/(?:console|admin)[\w-]*\.ts$/;

let api = null;
export function closeParser() { api?.close(); api = null; }

const k = (n) => n?.kind;
const unwrap = (n) => { while (n && WRAPPERS.has(n.kind)) n = n.expression; return n; };
const lastName = (n) => {
  n = unwrap(n);
  if (k(n) === SyntaxKind.Identifier) return n.text;
  if (k(n) === SyntaxKind.PropertyAccessExpression) return n.name.text;
  return '';
};

/** Raw error text in one TS/JS source: { line, text }. */
export function findRawErrorText(code, lineOffset = 1) {
  api ??= new API({ cwd: process.cwd() });
  const r = api.createSourceFile('/r.ts', code, { scriptKind: ScriptKind.TS });
  const sf = r.sourceFile;
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + lineOffset;

  // Locals that hold error text: const msg = errorMessage(err) / err.message.
  // Resolved by scope: a parameter or another function's `msg` is not one.
  const taintedDecls = new Set();
  const declaresIn = (scope, name) => {
    if (FUNCTIONS.has(scope.kind)) {
      for (const p of scope.parameters ?? []) if (k(p.name) === SyntaxKind.Identifier && p.name.text === name) return p;
    }
    if (k(scope) === SyntaxKind.CatchClause && scope.variableDeclaration?.name?.text === name) return scope.variableDeclaration;
    for (const st of scope.statements ?? []) {
      if (k(st) !== SyntaxKind.VariableStatement) continue;
      for (const d of st.declarationList.declarations) if (k(d.name) === SyntaxKind.Identifier && d.name.text === name) return d;
    }
    return null;
  };
  const bindingOf = (id) => {
    for (let p = id.parent; p; p = p.parent) {
      const d = declaresIn(p, id.text);
      if (d) return d;
    }
    return null;
  };
  const isTaintedExpr = (n) => {
    n = unwrap(n);
    if (k(n) === SyntaxKind.PropertyAccessExpression && n.name.text === 'message') {
      const recv = unwrap(n.expression);
      return ERRORISH.test(lastName(recv)) || (k(recv) === SyntaxKind.PropertyAccessExpression && recv.name.text === 'error');
    }
    if (k(n) === SyntaxKind.CallExpression) {
      const callee = lastName(n.expression);
      if (callee === 'errorMessage') return true;
      if (callee === 'String' && n.arguments[0] && ERRORISH.test(lastName(n.arguments[0]))) return true;
    }
    if (k(n) === SyntaxKind.Identifier && taintedDecls.size && taintedDecls.has(bindingOf(n))) return true;
    return false;
  };
  const containsTaint = (n) => {
    let hit = false;
    const visit = (m) => {
      if (hit) return;
      if (isTaintedExpr(m)) { hit = true; return; }
      // A translated lookup keyed by the error (friendly[msg]) is not its text.
      if (k(m) === SyntaxKind.ElementAccessExpression) { visit(m.expression); return; }
      m.forEachChild(visit);
    };
    visit(n);
    return hit;
  };
  const collect = (n) => {
    if (k(n) === SyntaxKind.VariableDeclaration && k(n.name) === SyntaxKind.Identifier && n.initializer && isTaintedExpr(n.initializer)) {
      taintedDecls.add(n);
    }
    n.forEachChild(collect);
  };
  collect(sf);

  const out = [];
  const visit = (n) => {
    if (k(n) === SyntaxKind.BinaryExpression && n.operatorToken.kind === SyntaxKind.EqualsToken
        && k(n.left) === SyntaxKind.PropertyAccessExpression && DOM_SINKS.has(n.left.name.text) && containsTaint(n.right)) {
      out.push({ line: lineOf(n), text: n.getText(sf).slice(0, 120) });
    } else if (k(n) === SyntaxKind.CallExpression && CALL_SINK.test(lastName(n.expression))
        && n.arguments.some((a) => containsTaint(a))) {
      out.push({ line: lineOf(n), text: n.getText(sf).slice(0, 120) });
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

/** Every place under src/ (console excluded) that shows an error's own text. */
export function scanSrc(root) {
  const out = [];
  for (const abs of walk(join(root, 'src'))) {
    const file = relative(root, abs).split('\\').join('/');
    if (CONSOLE_PATH.test(file)) continue;
    const text = readFileSync(abs, 'utf8');
    const sources = abs.endsWith('.astro') ? astroSources(text) : [{ code: text, line: 1 }];
    for (const s of sources) for (const p of findRawErrorText(s.code, s.line)) out.push({ file, ...p });
  }
  return out;
}

/** file -> count. */
export function countByFile(found) {
  const m = {};
  for (const f of found) m[f.file] = (m[f.file] ?? 0) + 1;
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b)));
}

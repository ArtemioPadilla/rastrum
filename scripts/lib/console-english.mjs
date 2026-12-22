/**
 * Finds words the console shows that are written into the code instead of
 * taken from src/i18n/{en,es}.json, so the Spanish console shows them in
 * English: text between tags in a console page's markup, and in its scripts
 * the strings that reach the page (HTML in a template, textContent / title /
 * placeholder / aria-label, a toast, alert or confirm, a label: / title: /
 * message: … property). A fallback after ?? or || is not counted: it shows
 * only when a translation is missing. Used by
 * tests/unit/console-english.test.ts as a ratchet.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { API, ScriptKind } from 'typescript/sync';
import { SyntaxKind } from 'typescript/ast';
import { astroSources } from '../check-client-schema-contract.mjs';

export const CONSOLE_PATH = /(?:^|\/)(?:Console[A-Z]\w*|Admin[A-Z]\w*)\.astro$|\/(?:console|consola|admin)\/|\/lib\/(?:console|admin)[\w-]*\.ts$/;

/** Names and terms that read the same in both languages. */
const SAME_IN_BOTH = /\b(?:Rastrum|GBIF|iNaturalist|PlantNet|Pl@ntNet|BirdNET|MegaDetector|Supabase|Cloudflare|GitHub|Darwin Core|GeoJSON|JSON|CSV|HMAC|SHA-256|JWT|UUID|URL|API|MCP|IUCN|CITES|NOM-059|CONABIO|SNIB|CONANP|pg_cron|cron|webhook|webhooks|Webhooks|email|e-mail|Email|ok|OK|Roles|Plantae|Animalia|Fungi|Chromista|Protozoa|Bacteria|Archaea)\b/g;

/** Text a person reads: a word of 3+ letters left after the same-in-both terms are removed. */
export function isWords(s) {
  const t = s
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\bhttps?:\/\/\S+/g, ' ') // an example address
    .replace(/\bx{3,}(?:-x+)*\b/gi, ' ') // a shape such as xxxxxxxx-xxxx
    .replace(SAME_IN_BOTH, ' ');
  return /[A-Za-z]*[a-z]{3,}/.test(t) && !/^[\s\W\d]*$/.test(t);
}

const ATTRS = /^(?:title|aria-label|placeholder|alt|aria-description|data-tooltip)$/i;

/**
 * Words in an Astro page's markup (frontmatter, scripts and styles removed):
 * text between tags, and title / aria-label / placeholder / alt values.
 * `{…}` is code, except markup written inside it.
 */
export function findMarkupWords(markup, lineOffset = 1) {
  const out = [];
  const stack = []; // 'js' | 'tag'
  let i = 0, text = '', textStart = 0;
  const lineAt = (pos) => markup.slice(0, pos).split('\n').length - 1 + lineOffset;
  const inJs = () => stack[stack.length - 1] === 'js';
  const flush = () => {
    if (text.trim() && isWords(text)) out.push({ line: lineAt(textStart), text: text.trim().slice(0, 80) });
    text = '';
  };
  while (i < markup.length) {
    const ch = markup[i];
    if (inJs()) {
      if (ch === '"' || ch === "'" || ch === '`') {
        // A string in code: skip it.
        const q = ch; i++;
        while (i < markup.length && markup[i] !== q) { if (markup[i] === '\\') i++; i++; }
        i++; continue;
      }
      if (ch === '{') { stack.push('js'); i++; continue; }
      if (ch === '}') { stack.pop(); i++; continue; }
      if (ch === '<' && /[A-Za-z/!]/.test(markup[i + 1] ?? '')) { /* markup inside code */ } else { i++; continue; }
    }
    if (ch === '{') { flush(); stack.push('js'); i++; continue; }
    if (ch === '<' && markup.startsWith('<!--', i)) { flush(); const e = markup.indexOf('-->', i); i = e < 0 ? markup.length : e + 3; continue; }
    if (ch === '<' && markup[i + 1] === '!') { flush(); const e = markup.indexOf('>', i); i = e < 0 ? markup.length : e + 1; continue; }
    if (ch === '<' && /[A-Za-z/]/.test(markup[i + 1] ?? '')) {
      flush();
      // A tag: read to its '>' (quotes and {…} skipped), noting literal attributes.
      const closing = markup[i + 1] === '/';
      let j = i + 1, depth = 0, quote = '';
      for (; j < markup.length; j++) {
        const c = markup[j];
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'" || (c === '`' && depth > 0)) quote = c;
        else if (c === '{') depth++;
        else if (c === '}') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      const tag = markup.slice(i, j + 1);
      for (const m of tag.matchAll(/\s([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)) {
        if (ATTRS.test(m[1]) && isWords(m[3])) out.push({ line: lineAt(i), text: `${m[1]}="${m[3].slice(0, 70)}"` });
      }
      const selfClosing = /\/\s*>$/.test(tag) || /^<(?:br|hr|img|input|meta|link|source|wbr|area|col|embed|track|param)\b/i.test(tag);
      if (closing) {
        while (stack.length && stack[stack.length - 1] !== 'js') { stack.pop(); break; }
      } else if (!selfClosing) stack.push('tag');
      i = j + 1; textStart = i; continue;
    }
    if (!text) textStart = i;
    text += ch; i++;
  }
  flush();
  return out;
}

/** The markup of an .astro file: frontmatter, <script> and <style> blanked (line numbers kept). */
export function astroMarkup(text) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let m = text.replace(/^---\r?\n[\s\S]*?\r?\n---/, blank);
  m = m.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, blank);
  return m;
}

const SINK_PROPS = new Set(['textContent', 'innerText', 'innerHTML', 'outerHTML', 'title', 'placeholder', 'ariaLabel', 'alt']);
const SINK_CALLS = /^(?:showToast|toast|alert|confirm|prompt|show\w*(?:Msg|Message|Notice)|set\w*(?:Error|Status|Message|Msg))$/;
const LABEL_KEYS = new Set(['label', 'title', 'error', 'text', 'message', 'heading', 'description', 'placeholder', 'hint', 'tooltip', 'emptyText', 'loadingText', 'confirmText', 'confirmLabel', 'cancelLabel', 'subtitle']);
const QUIET_CALLS = /^(?:warn|log|error|info|debug|logLoadFailure|querySelector|querySelectorAll|getElementById|closest|matches|setAttribute|getAttribute|removeAttribute|toggleAttribute|add|remove|toggle|contains|startsWith|endsWith|includes|split|replace|replaceAll|test|match|from|select|eq|neq|rpc|order|is|in|or|ilike|like|filter|fetch|invoke|addEventListener|createElement|import|format|toLocaleString|toLocaleDateString|Intl|t|escapeHtml|encodeURIComponent)$/;

let api = null;
export function closeParser() { api?.close(); api = null; }

const k = (n) => n?.kind;
const lastName = (n) => {
  if (k(n) === SyntaxKind.Identifier) return n.text;
  if (k(n) === SyntaxKind.PropertyAccessExpression) return n.name.text;
  return '';
};

/** Text between tags and literal title/aria-label/placeholder/alt in an HTML string. */
function htmlWords(raw) {
  const found = [];
  if (!/<[A-Za-z/]/.test(raw)) return found;
  for (const m of raw.matchAll(/>([^<>]*)</g)) {
    const t = m[1].replace(/\$\{[^}]*\}/g, ' ');
    if (isWords(t)) found.push(t.trim());
  }
  for (const m of raw.matchAll(/\s(title|aria-label|placeholder|alt)\s*=\s*"([^"$]*)"/gi)) {
    if (isWords(m[2])) found.push(`${m[1]}="${m[2]}"`);
  }
  return found;
}

/** Words a console script puts on the page: { line, text }. */
export function findScriptWords(code, lineOffset = 1) {
  api ??= new API({ cwd: process.cwd() });
  const r = api.createSourceFile('/c.ts', code, { scriptKind: ScriptKind.TS });
  const sf = r.sourceFile;
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + lineOffset;
  const out = [];
  const isString = (n) => k(n) === SyntaxKind.StringLiteral || k(n) === SyntaxKind.NoSubstitutionTemplateLiteral;
  const isFallback = (n) => {
    const p = n.parent;
    return k(p) === SyntaxKind.BinaryExpression && p.right === n
      && (p.operatorToken.kind === SyntaxKind.QuestionQuestionToken || p.operatorToken.kind === SyntaxKind.BarBarToken);
  };
  // Inside a call whose strings are not shown (logging, selectors, queries).
  const inQuietCall = (n) => {
    for (let p = n.parent; p; p = p.parent) {
      if (k(p) === SyntaxKind.CallExpression) {
        const name = lastName(p.expression);
        if (SINK_CALLS.test(name)) return false;
        if (QUIET_CALLS.test(name)) return true;
      }
      if (k(p) === SyntaxKind.Block || k(p) === SyntaxKind.SourceFile) return false;
    }
    return false;
  };
  // Where a plain string ends up: a DOM text property, a toast, a label: property.
  const plainSink = (n) => {
    let c = n;
    for (let p = n.parent; p; c = p, p = p.parent) {
      if (k(p) === SyntaxKind.ParenthesizedExpression || k(p) === SyntaxKind.ConditionalExpression
          || (k(p) === SyntaxKind.BinaryExpression && p.operatorToken.kind === SyntaxKind.PlusToken)) continue;
      if (k(p) === SyntaxKind.BinaryExpression && p.operatorToken.kind === SyntaxKind.EqualsToken && p.right === c) {
        return k(p.left) === SyntaxKind.PropertyAccessExpression && SINK_PROPS.has(p.left.name.text);
      }
      if (k(p) === SyntaxKind.PropertyAssignment && p.initializer === c) {
        const key = k(p.name) === SyntaxKind.Identifier || k(p.name) === SyntaxKind.StringLiteral ? p.name.text : '';
        return LABEL_KEYS.has(key);
      }
      if (k(p) === SyntaxKind.CallExpression) {
        const name = lastName(p.expression);
        if (SINK_CALLS.test(name)) return true;
        if (name === 'setAttribute' && p.arguments[1] === c && isString(p.arguments[0])) {
          return /^(?:title|aria-label|placeholder|alt)$/i.test(p.arguments[0].text);
        }
        return false;
      }
      return false;
    }
    return false;
  };
  const visit = (n) => {
    if (isString(n) || k(n) === SyntaxKind.TemplateExpression) {
      if (!isFallback(n) && !inQuietCall(n)) {
        const raw = k(n) === SyntaxKind.TemplateExpression
          ? [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join('${}')
          : n.text;
        const html = htmlWords(raw);
        if (html.length) {
          for (const t of html) out.push({ line: lineOf(n), text: t.slice(0, 80) });
        } else if (!/<[A-Za-z/]/.test(raw) && isWords(raw.replace(/\$\{\}/g, ' ')) && plainSink(n)) {
          out.push({ line: lineOf(n), text: raw.slice(0, 80) });
        }
      }
      if (k(n) !== SyntaxKind.TemplateExpression) return;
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

/** Every hard-coded word the console shows, under src/. */
export function scanSrc(root) {
  const out = [];
  for (const abs of walk(join(root, 'src'))) {
    const file = relative(root, abs).split('\\').join('/');
    // A page under src/pages/{en,es}/ is written in its own language.
    if (!CONSOLE_PATH.test(file) || /^src\/pages\/(?:en|es)\//.test(file)) continue;
    const text = readFileSync(abs, 'utf8');
    if (abs.endsWith('.astro')) {
      for (const p of findMarkupWords(astroMarkup(text))) out.push({ file, ...p });
      // Frontmatter is server code whose strings reach the page only through
      // the markup, which is scanned; the client scripts are scanned here.
      for (const s of astroSources(text).slice(text.startsWith('---') ? 1 : 0)) {
        for (const p of findScriptWords(s.code, s.line)) out.push({ file, ...p });
      }
    } else {
      for (const p of findScriptWords(text)) out.push({ file, ...p });
    }
  }
  return out;
}

/** file -> count. */
export function countByFile(found) {
  const m = {};
  for (const f of found) m[f.file] = (m[f.file] ?? 0) + 1;
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b)));
}

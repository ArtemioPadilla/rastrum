/**
 * Ratchet: words the console shows that are written into the code instead
 * of src/i18n/{en,es}.json, so the Spanish console shows them in English.
 * scripts/lib/console-english.mjs reads every console page and script;
 * tests/unit/console-english-baseline.json holds today's count per file and
 * may only go down, both ways like raw-error-text: more fails, fewer fails
 * until the baseline is lowered. A new label goes in the i18n files and
 * reaches a script through a data-* attribute (see ConsoleUsersView).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeParser, countByFile, findMarkupWords, findScriptWords, isWords, scanSrc,
} from '../../scripts/lib/console-english.mjs';

const ROOT = join(__dirname, '../..');
const BASELINE: Record<string, number> = JSON.parse(readFileSync(join(__dirname, 'console-english-baseline.json'), 'utf8'));

afterAll(() => closeParser());

describe('isWords', () => {
  it.each([
    ['Loading…', true],
    ['Revoke', true],
    ['—', false],
    ['12 / 30', false],
    ['GeoJSON', false],
    ['CSV', false],
    ['xxxxxxxx-xxxx-xxxx', false],
    ['https://example.com/hook', false],
    ['&times;', false],
  ])('%s', (s, want) => {
    expect(isWords(s)).toBe(want);
  });
});

describe('findMarkupWords', () => {
  it.each([
    ['text between tags', '<p>Clear filters</p>', 1],
    ['a translated expression', '<p>{tr.console.loading}</p>', 0],
    ['markup written inside code', "<div>{ok && <span>soon</span>}</div>", 1],
    ['a string in code', "<div>{ok ? 'yes' : x}</div>", 0],
    ['a placeholder', '<input placeholder="uuid or username" />', 1],
    ['a translated placeholder', '<input placeholder={tr.console.placeholder_user} />', 0],
    ['a class list', '<p class="text-sm text-zinc-600">{x}</p>', 0],
    ['a doctype and a comment', '<!doctype html><!-- Clear filters -->', 0],
  ])('%s', (_name, markup, n) => {
    expect(findMarkupWords(markup)).toHaveLength(n);
  });
});

describe('findScriptWords', () => {
  it.each([
    ['textContent', "el.textContent = 'Session expired.';", 1],
    ['HTML in a template', 'ul.innerHTML = `<li class="px-2">${name}<span>retired</span></li>`;', 1],
    ['a title attribute in HTML', 'x.innerHTML = `<button title="Revoke">&times;</button>`;', 1],
    ['a slide-over title', "document.dispatchEvent(new CustomEvent('o', { detail: { title: 'Ban user' } }));", 1],
    ['a slide-over error', "document.dispatchEvent(new CustomEvent('d', { detail: { ok: false, error: 'Session expired.' } }));", 1],
    ['a status helper', "showActionMsg('Badge awarded successfully.', false);", 1],
    ['a fallback after ??', "const l = el.dataset.label ?? 'Revoke';", 0],
    ['a translated value', 'el.textContent = labels.revoke ?? "";', 0],
    ['logging', "console.warn('console: loadActivity failed', err);", 0],
    ['a selector', "document.querySelector('section[data-label-retired]');", 0],
    ['a query', "supabase.from('observations').select('id, observer_id');", 0],
    ['a class list', "el.className = 'font-medium text-red-600';", 0],
  ])('%s', (_name, code, n) => {
    expect(findScriptWords(code)).toHaveLength(n);
  });
});

describe('console words in src/ (ratchet)', () => {
  const current: Record<string, number> = countByFile(scanSrc(ROOT));
  const hint = 'node -e "import(\'./scripts/lib/console-english.mjs\').then(m=>{const q=m.scanSrc(process.cwd());m.closeParser();require(\'fs\').writeFileSync(\'tests/unit/console-english-baseline.json\',JSON.stringify(m.countByFile(q),null,2)+\'\\\\n\')})"';

  it('no console file shows more hard-coded words than its baseline', () => {
    const over = Object.entries(current)
      .filter(([f, n]) => n > (BASELINE[f] ?? 0))
      .map(([f, n]) => `${f}: ${n} (baseline ${BASELINE[f] ?? 0})`);
    expect(over, 'put the words in src/i18n/{en,es}.json (scripts read them from a data-* attribute)').toEqual([]);
  });

  it('the baseline is lowered when a file improves', () => {
    const under = Object.entries(BASELINE)
      .filter(([f, n]) => (current[f] ?? 0) < n)
      .map(([f, n]) => `${f}: ${current[f] ?? 0} (baseline ${n})`);
    expect(under, `lower the baseline: ${hint}`).toEqual([]);
  });
});

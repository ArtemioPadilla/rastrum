/**
 * Ratchet: places outside the console that put an error's own text on a
 * page (err.message, errorMessage(err), String(err), or a local holding
 * one, reaching textContent / innerHTML / a toast / alert / set…Error).
 * Visitors get a translated sentence and the code goes to the console
 * (src/lib/load-error.ts, src/lib/sync-notices.ts). scripts/lib/raw-error-text.mjs
 * parses every script; tests/unit/raw-error-text-baseline.json holds
 * today's count per file and may only go down, both ways like
 * unchecked-queries: more fails, fewer fails until the baseline is lowered.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeParser, countByFile, findRawErrorText, scanSrc } from '../../scripts/lib/raw-error-text.mjs';

const ROOT = join(__dirname, '../..');
const BASELINE: Record<string, number> = JSON.parse(readFileSync(join(__dirname, 'raw-error-text-baseline.json'), 'utf8'));

afterAll(() => closeParser());

describe('findRawErrorText', () => {
  it.each([
    ['textContent = error.message', "el.textContent = error.message;", 1],
    ['a cast', "el.textContent = (err as Error).message;", 1],
    ['optional chaining', "el.textContent = err?.message ?? 'x';", 1],
    ['result.error.message', "el.textContent = result.error.message;", 1],
    ['errorMessage()', "el.innerHTML = `<p>${errorMessage(e)}</p>`;", 1],
    ['String(err)', "el.textContent = String(err);", 1],
    ['a toast', "showToast({ message: (err as Error).message, variant: 'error' });", 1],
    ['a template filled with it', "showToast(tpl.replace('{msg}', errorMessage(err)));", 1],
    ['a status setter', "setIdentityStatus(err.message, true);", 1],
    ['a local holding it', "try {} catch (err) { const msg = errorMessage(err); box.textContent = msg; }", 1],
    ['alert()', "alert(e.message);", 1],
    ['a translated sentence', "el.textContent = tr.common.load_error;", 0],
    ['a parameter that happens to be called msg', "const msg = err.message; function show(msg: string) { el.textContent = msg; }", 0],
    ['a lookup keyed by the error', "const msg = err.message; el.textContent = friendly[msg] ?? fallback;", 0],
    ['logging it', "console.warn('x', err.message);", 0],
    ['an app result message', "el.textContent = result.message;", 0],
  ])('%s', (_name, code, n) => {
    expect(findRawErrorText(code)).toHaveLength(n);
  });
});

describe('raw error text in src/ (ratchet)', () => {
  const current: Record<string, number> = countByFile(scanSrc(ROOT));
  const hint = 'node -e "import(\'./scripts/lib/raw-error-text.mjs\').then(m=>{const q=m.scanSrc(process.cwd());m.closeParser();require(\'fs\').writeFileSync(\'tests/unit/raw-error-text-baseline.json\',JSON.stringify(m.countByFile(q),null,2)+\'\\\\n\')})"';

  it('no file shows more raw error text than its baseline', () => {
    const over = Object.entries(current)
      .filter(([f, n]) => n > (BASELINE[f] ?? 0))
      .map(([f, n]) => `${f}: ${n} (baseline ${BASELINE[f] ?? 0})`);
    expect(over, 'show a translated sentence and log the code (src/lib/load-error.ts)').toEqual([]);
  });

  it('the baseline is lowered when a file improves', () => {
    const under = Object.entries(BASELINE)
      .filter(([f, n]) => (current[f] ?? 0) < n)
      .map(([f, n]) => `${f}: ${current[f] ?? 0} (baseline ${n})`);
    expect(under, `lower the baseline: ${hint}`).toEqual([]);
  });
});
